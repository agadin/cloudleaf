/**
 * Project sharing: invites, members, leave, ownership transfer — Overleaf semantics
 * (upstream CollaboratorsRouter / CollaboratorsInviteController / CollaboratorsController /
 * OwnershipTransferHandler), same routes, request bodies and responses.
 *
 * Cloudleaf differences:
 * - No email. The owner copies the invite link from the Share modal (`GET /project/:id/invite/:inviteId/link`,
 *   Cloudleaf-only). The token is stored hashed (lookup) and AES-GCM-encrypted under SIGNING_KEY (so the
 *   link can be copied again). "Resend" regenerates the token, so the old link stops working.
 * - One pending invite per (project, email) (D1 UNIQUE); inviting the same address again replaces it.
 * - No collaborator limits, no access requests, no link sharing (`/project/:id/tokens` and
 *   `publicAccessLevel: tokenBased` answer 403, like upstream without the link-sharing feature).
 * - Password mode: the invite page is reachable without a session (auth/session.ts isPublicAuthPath) and
 *   asks the visitor to log in. The link does not create accounts, except when the instance administrator
 *   ticked "also let them create a Cloudleaf account" (`cloudleafCreateAccount: true`) — then the page
 *   offers a signup form for the invited address.
 *
 * Live effect: membership changes are broadcast through ProjectDO.emitToRoom with upstream's events.
 * The DO (project-do/index.ts shouldDisconnect) disconnects the affected user's sockets on
 * `userRemovedFromProject` (after `project:access:revoked`) and `project:collaboratorAccessLevel:changed`;
 * the editor reconnects and joinProject returns the new permissionsLevel (or is refused).
 */
import type { Env, SessionUser } from '../../contracts'
import { authMode } from '../../auth/mode'
import { sessionFromRequest } from '../../auth/session'
import { findUserByEmail, getCredential, ensureUser, setPassword, deleteInvite as deleteAccountInvite, normEmail, validEmail } from '../../auth/store'
import { hashPassword, sha256Hex } from '../../auth/crypto'
import { form, newPasswordProblem, sameOrigin, startSession } from '../../auth/routes'
import { sourceUrl } from '../../auth/mode'
import { renderProjectInvitePage } from '../../pages/auth'
import { newObjectId } from '../../lib/ids'
import { csrfTokenFor } from '../auth'
import { getUserRow, parseJson, type ProjectRow, type UserRow } from '../db'
import { emitToRoom } from '../do'
import { isHexId, jsonBody, requireProject, router, type C } from '../http'
import { ApiError } from '../ops'
import { getProject, permissionsFor, type PermissionsLevel } from '../project-store'

export const sharingApp = router()

export const INVITE_TTL_MS = 30 * 24 * 3600_000 // upstream ProjectInvite.expires: 30 days
const PRIVILEGES = ['readOnly', 'readAndWrite', 'review'] as const
type Privilege = (typeof PRIVILEGES)[number]
const isPrivilege = (p: unknown): p is Privilege => typeof p === 'string' && (PRIVILEGES as readonly string[]).includes(p)
const rank: Record<PermissionsLevel, number> = { readOnly: 0, review: 1, readAndWrite: 2, owner: 3 }

interface InviteRow {
  id: string
  project_id: string
  email: string
  privileges: string
  sending_user_id: string | null
  created_at: number
  expires_at: number
  token_hash: string | null
  token_enc: string | null
  allow_signup: number
}

// ---------- token helpers ----------
const te = new TextEncoder()
const td = new TextDecoder()
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), ch => ch.charCodeAt(0))

/** 24 random bytes as hex — CollaboratorsInviteHelper.generateToken. */
function generateToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('')
}
const isToken = (t: unknown): t is string => typeof t === 'string' && /^[0-9a-f]{48}$/.test(t)

async function tokenKey(env: Pick<Env, 'SIGNING_KEY'>): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', te.encode(env.SIGNING_KEY || 'cloudleaf'), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: te.encode('cloudleaf-project-invite'), info: te.encode('invite-token-v1') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}
async function encryptInviteToken(env: Env, inviteId: string, token: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(inviteId) }, await tokenKey(env), te.encode(token))
  return `v1.${b64(iv)}.${b64(new Uint8Array(ct))}`
}
async function decryptInviteToken(env: Env, inviteId: string, blob: string | null): Promise<string | null> {
  const [v, iv, ct] = (blob ?? '').split('.')
  if (v !== 'v1' || !iv || !ct) return null
  try {
    return td.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv), additionalData: te.encode(inviteId) }, await tokenKey(env), unb64(ct)))
  } catch {
    return null // SIGNING_KEY changed: the owner regenerates the link
  }
}

const inviteUrl = (c: C, projectId: string, token: string) => `${new URL(c.req.url).origin}/project/${projectId}/invite/token/${token}`
const inviteView = (i: Pick<InviteRow, 'id' | 'email' | 'privileges'>) => ({ _id: i.id, email: i.email, privileges: i.privileges })

async function findInviteByToken(db: D1Database, projectId: string, token: string): Promise<InviteRow | null> {
  if (!isHexId(projectId) || !isToken(token)) return null
  const row = await db.prepare('SELECT * FROM project_invites WHERE project_id = ? AND token_hash = ?').bind(projectId, await sha256Hex(token)).first<InviteRow>()
  if (!row || row.expires_at <= Date.now()) return null
  return row
}

/** CollaboratorsInviteHandler.inviteToProject (one row per email: re-inviting replaces token + privileges). */
async function createInvite(c: C, projectId: string, email: string, privileges: Privilege, allowSignup: boolean): Promise<InviteRow> {
  const db = c.env.DB
  const existing = await db.prepare('SELECT id FROM project_invites WHERE project_id = ? AND email = ?').bind(projectId, email).first<{ id: string }>()
  const id = existing?.id ?? newObjectId()
  const token = generateToken()
  const now = Date.now()
  const row: InviteRow = {
    id,
    project_id: projectId,
    email,
    privileges,
    sending_user_id: c.var.user.id,
    created_at: now,
    expires_at: now + INVITE_TTL_MS,
    token_hash: await sha256Hex(token),
    token_enc: await encryptInviteToken(c.env, id, token),
    allow_signup: allowSignup ? 1 : 0,
  }
  await db
    .prepare(
      `INSERT INTO project_invites (id, project_id, email, privileges, sending_user_id, created_at, expires_at, token_hash, token_enc, allow_signup)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
       ON CONFLICT(project_id, email) DO UPDATE SET privileges = ?4, sending_user_id = ?5, created_at = ?6, expires_at = ?7,
         token_hash = ?8, token_enc = ?9, allow_signup = ?10`,
    )
    .bind(row.id, projectId, email, privileges, row.sending_user_id, now, row.expires_at, row.token_hash, row.token_enc, row.allow_signup)
    .run()
  return row
}

/** Password mode: is the current user the instance administrator? */
export async function isInstanceAdmin(env: Env, userId: string): Promise<boolean> {
  if (authMode(env) !== 'password') return false
  return (await getCredential(env.DB, userId))?.is_admin === 1
}

const membershipChanged = (env: Env, projectId: string, what: { members?: boolean; invites?: boolean }) =>
  emitToRoom(env, projectId, 'project:membership:changed', what).catch(err => console.warn('emit membership:changed failed', String(err)))

/**
 * Reviewers get track changes switched on for themselves (CollaboratorsHandler.setCollaboratorPrivilegeLevel /
 * addUserIdToProject + convertTrackChangesToExplicitFormat), broadcast as `toggle-track-changes`.
 */
async function enableTrackChangesFor(env: Env, project: ProjectRow, userId: string) {
  const db = env.DB
  const fresh = await db.prepare('SELECT track_changes_json FROM projects WHERE id = ?').bind(project.id).first<{ track_changes_json: string | null }>()
  const cur = parseJson<boolean | Record<string, boolean>>(fresh?.track_changes_json ?? null, false)
  let state: Record<string, boolean>
  if (cur && typeof cur === 'object') state = { ...cur }
  else if (cur === true) {
    state = { [project.owner_id]: true }
    const rs = await db.prepare("SELECT user_id FROM project_members WHERE project_id = ? AND pending = 0 AND privilege IN ('readAndWrite', 'review')").bind(project.id).all<{ user_id: string }>()
    for (const r of rs.results) state[r.user_id] = true
  } else state = {}
  if (state[userId] === true) return
  state[userId] = true
  await db.prepare('UPDATE projects SET track_changes_json = ? WHERE id = ?').bind(JSON.stringify(state), project.id).run()
  await emitToRoom(env, project.id, 'toggle-track-changes', state).catch(() => {})
}

/** Adds (or changes) a member. Returns the previous level, or null if they were not a member. */
async function setMember(env: Env, project: ProjectRow, userId: string, privilege: Privilege) {
  await env.DB.prepare(
    `INSERT INTO project_members (project_id, user_id, privilege, pending, created) VALUES (?, ?, ?, 0, ?)
     ON CONFLICT(project_id, user_id) DO UPDATE SET privilege = excluded.privilege, pending = 0`,
  )
    .bind(project.id, userId, privilege, Date.now())
    .run()
  if (privilege === 'review') await enableTrackChangesFor(env, project, userId)
}

/** CollaboratorsController._removeUserIdFromProject: membership + the user's per-project state (tags, dashboard folder, archive/trash). */
async function removeMember(env: Env, projectId: string, userId: string) {
  const db = env.DB
  await db.batch([
    db.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').bind(projectId, userId),
    db.prepare('DELETE FROM tag_projects WHERE project_id = ? AND tag_id IN (SELECT id FROM tags WHERE user_id = ?)').bind(projectId, userId),
    db.prepare('DELETE FROM project_folder_items WHERE project_id = ? AND user_id = ?').bind(projectId, userId),
    db.prepare('DELETE FROM project_user_state WHERE project_id = ? AND user_id = ?').bind(projectId, userId),
  ])
  // the DO sends `project:access:revoked` to this user's sockets and disconnects them
  await emitToRoom(env, projectId, 'userRemovedFromProject', userId).catch(err => console.warn('emit userRemovedFromProject failed', String(err)))
}

// ---------- invites (owner) ----------
sharingApp.get('/project/:id{[0-9a-f]+}/invites', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'owner')
  const rs = await c.env.DB.prepare('SELECT id, email, privileges FROM project_invites WHERE project_id = ? AND expires_at > ? ORDER BY created_at').bind(id, Date.now()).all<InviteRow>()
  return c.json({ invites: rs.results.map(inviteView) })
})

sharingApp.post('/project/:id{[0-9a-f]+}/invite', async c => {
  const id = c.req.param('id')
  const { project } = await requireProject(c, id, 'owner')
  const body = await jsonBody(c)
  if (!isPrivilege(body.privileges)) throw new ApiError(400, { errorReason: 'invalid_privileges' })
  const rawEmail = typeof body.email === 'string' ? body.email : ''
  if (rawEmail === c.var.user.email) return c.json({ invite: null, error: 'cannot_invite_self' })
  const email = normEmail(rawEmail)
  if (!validEmail(email)) return c.json({ errorReason: 'invalid_email' }, 400)
  if (email === normEmail(c.var.user.email)) return c.json({ invite: null, error: 'cannot_invite_self' })
  // Cloudleaf: "also let them create a Cloudleaf account" — honoured only for the password-mode instance admin
  const allowSignup = body.cloudleafCreateAccount === true && (await isInstanceAdmin(c.env, c.var.user.id))
  const invite = await createInvite(c, project.id, email, body.privileges, allowSignup)
  await membershipChanged(c.env, id, { invites: true })
  return c.json({ invite: inviteView(invite) })
})

sharingApp.delete('/project/:id{[0-9a-f]+}/invite/:inviteId{[0-9a-f]{24}}', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'owner')
  const r = await c.env.DB.prepare('DELETE FROM project_invites WHERE project_id = ? AND id = ?').bind(id, c.req.param('inviteId')).run()
  if ((r.meta.changes ?? 0) > 0) await membershipChanged(c.env, id, { invites: true })
  return c.body(null, 204)
})

/** generateNewInvite: new token (the old link stops working) and a fresh 30-day expiry. 201, or 404 if gone. */
sharingApp.post('/project/:id{[0-9a-f]+}/invite/:inviteId{[0-9a-f]{24}}/resend', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'owner')
  const old = await c.env.DB.prepare('SELECT * FROM project_invites WHERE project_id = ? AND id = ?').bind(id, c.req.param('inviteId')).first<InviteRow>()
  if (!old) return c.body(null, 404)
  await createInvite(c, id, old.email, isPrivilege(old.privileges) ? old.privileges : 'readOnly', !!old.allow_signup)
  await membershipChanged(c.env, id, { invites: true })
  return c.body(null, 201)
})

/** Cloudleaf-only (no email): the invite link, for the Share modal's "Copy invite link". */
sharingApp.get('/project/:id{[0-9a-f]+}/invite/:inviteId{[0-9a-f]{24}}/link', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'owner')
  const row = await c.env.DB.prepare('SELECT * FROM project_invites WHERE project_id = ? AND id = ?').bind(id, c.req.param('inviteId')).first<InviteRow>()
  if (!row || row.expires_at <= Date.now()) return c.json({ message: 'invite not found' }, 404)
  const token = await decryptInviteToken(c.env, row.id, row.token_enc)
  if (!token) return c.json({ message: 'link unavailable, regenerate it' }, 409)
  return c.json({ url: inviteUrl(c, id, token), email: row.email, privileges: row.privileges, expires: new Date(row.expires_at).toISOString() })
})

// ---------- invite link: view + accept ----------
async function currentUser(c: C): Promise<SessionUser | null> {
  const u = c.get('user') as SessionUser | undefined
  if (u) return u
  // password mode: the invite page is a public path, so the middleware did not resolve the session
  return (await sessionFromRequest(c.req.raw, c.env))?.user ?? null
}

const pageCommon = (env: Env) => ({ sourceUrl: sourceUrl(env) })
const invalidPage = (c: C, loggedIn: boolean) => renderProjectInvitePage(pageCommon(c.env), { kind: 'invalid', loggedIn })
const ownerName = (u: UserRow | null) => (u ? [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email : 'The project owner')

async function canSignUp(env: Env, invite: InviteRow): Promise<boolean> {
  if (authMode(env) !== 'password' || !invite.allow_signup || !invite.sending_user_id) return false
  if (!(await isInstanceAdmin(env, invite.sending_user_id))) return false
  const existing = await findUserByEmail(env.DB, invite.email)
  return !existing || !(await getCredential(env.DB, existing.id))
}

async function invitePage(c: C, signupState?: { firstName?: string; lastName?: string; error?: string | null; status?: number }) {
  const projectId = c.req.param('id')!
  const token = c.req.param('token')!
  const user = await currentUser(c)
  const project = await getProject(c.env.DB, projectId)
  // already a member (or the owner): straight to the project (viewInvite)
  if (user && project && (await permissionsFor(c.env.DB, project, user.id))) return c.redirect(`/project/${projectId}`)
  const invite = project ? await findInviteByToken(c.env.DB, projectId, token) : null
  if (!project || !invite) return invalidPage(c, !!user)
  const owner = await getUserRow(c.env.DB, invite.sending_user_id ?? project.owner_id)
  const base = { projectName: project.name, ownerName: ownerName(owner), privileges: invite.privileges, inviteEmail: invite.email }
  const path = `/project/${projectId}/invite/token/${token}`
  if (!user) {
    return renderProjectInvitePage(pageCommon(c.env), {
      kind: 'login',
      ...base,
      loginHref: `/login?redir=${encodeURIComponent(path)}`,
      signup: (await canSignUp(c.env, invite)) ? { action: `${path}/signup`, ...signupState } : undefined,
      status: signupState?.status,
    })
  }
  return renderProjectInvitePage(pageCommon(c.env), {
    kind: 'join',
    ...base,
    action: `${path}/accept`,
    csrfToken: await csrfTokenFor(c.env, user.id),
    userEmail: user.email,
  })
}

sharingApp.get('/project/:id{[0-9a-f]{24}}/invite/token/:token', c => invitePage(c))

/**
 * acceptInvite. The token is the authority: the accepting account's email need not match the invite's.
 * Existing members are upgraded if the invite grants more, never downgraded.
 */
async function acceptInvite(env: Env, project: ProjectRow, invite: InviteRow, user: SessionUser) {
  const db = env.DB
  const current = await permissionsFor(db, project, user.id)
  const privilege: Privilege = isPrivilege(invite.privileges) ? invite.privileges : 'readOnly'
  // single use: whoever deletes the row first wins
  const del = await db.prepare('DELETE FROM project_invites WHERE id = ? AND token_hash = ?').bind(invite.id, invite.token_hash).run()
  if ((del.meta.changes ?? 0) === 0) return false
  if (current) {
    if (current !== 'owner' && rank[privilege] > rank[current]) {
      await setMember(env, project, user.id, privilege)
      await emitToRoom(env, project.id, 'project:collaboratorAccessLevel:changed', { userId: user.id }).catch(() => {})
    }
  } else {
    await setMember(env, project, user.id, privilege)
  }
  // remove any other pending invite for this user's address (revokeInviteForUser)
  await db.prepare('DELETE FROM project_invites WHERE project_id = ? AND email = ?').bind(project.id, normEmail(user.email)).run()
  await membershipChanged(env, project.id, { invites: true, members: true })
  return true
}

sharingApp.post('/project/:id{[0-9a-f]{24}}/invite/token/:token/accept', async c => {
  const projectId = c.req.param('id')
  const project = await getProject(c.env.DB, projectId)
  const invite = project ? await findInviteByToken(c.env.DB, projectId, c.req.param('token')) : null
  if (!project || !invite) {
    // already a member (e.g. double submit): go to the project, like viewInvite
    if (project && (await permissionsFor(c.env.DB, project, c.var.user.id))) return c.redirect(`/project/${projectId}`, 303)
    return invalidPage(c, true)
  }
  if (!(await acceptInvite(c.env, project, invite, c.var.user))) return invalidPage(c, true)
  if (c.req.header('x-requested-with') === 'XMLHttpRequest') return c.body(null, 204)
  return c.redirect(`/project/${projectId}`, 303)
})

/** Password mode, admin-sent invite with "also create an account": create the account for the invited address, sign in, join. */
sharingApp.post('/project/:id{[0-9a-f]{24}}/invite/token/:token/signup', async c => {
  if (authMode(c.env) !== 'password') throw new ApiError(404)
  if (!sameOrigin(c)) return c.text('Forbidden', 403)
  const db = c.env.DB
  const projectId = c.req.param('id')
  const project = await getProject(db, projectId)
  const invite = project ? await findInviteByToken(db, projectId, c.req.param('token')) : null
  if (!project || !invite || !(await canSignUp(c.env, invite))) return invalidPage(c, false)
  const f = await form(c)
  const firstName = (f.first_name ?? '').trim().slice(0, 255)
  const lastName = (f.last_name ?? '').trim().slice(0, 255)
  const problem = newPasswordProblem(f, invite.email)
  if (problem) return invitePage(c, { firstName, lastName, error: problem, status: 400 })
  const hash = await hashPassword(f.password)
  const existing = await findUserByEmail(db, invite.email)
  const user = await ensureUser(db, invite.email, firstName, lastName, false)
  if (existing && (firstName || lastName)) await db.prepare('UPDATE users SET first_name = ?, last_name = ? WHERE id = ?').bind(firstName || existing.first_name, lastName, user.id).run()
  await setPassword(db, user.id, hash, false)
  await deleteAccountInvite(db, invite.email) // a pending /invite/<token> account link for the same address is now moot
  const sessionUser: SessionUser = { id: user.id, email: user.email, firstName: firstName || user.first_name, lastName: lastName || user.last_name }
  if (!(await acceptInvite(c.env, project, invite, sessionUser))) return invalidPage(c, false)
  return startSession(c, user.id, `/project/${projectId}`)
})

// ---------- members ----------
sharingApp.get('/project/:id{[0-9a-f]+}/members', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const rs = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.first_name, u.last_name, u.sign_up_date, m.privilege FROM project_members m JOIN users u ON u.id = m.user_id
     WHERE m.project_id = ? AND m.pending = 0 ORDER BY m.created`,
  )
    .bind(id)
    .all<any>()
  return c.json({
    members: rs.results.map(r => ({
      _id: r.id,
      email: r.email,
      first_name: r.first_name,
      last_name: r.last_name,
      privileges: r.privilege,
      signUpDate: new Date(r.sign_up_date).toISOString(),
    })),
  })
})

async function memberOr404(c: C, projectId: string, userId: string) {
  if (!isHexId(userId)) throw new ApiError(404)
  const m = await c.env.DB.prepare('SELECT privilege FROM project_members WHERE project_id = ? AND user_id = ? AND pending = 0').bind(projectId, userId).first<{ privilege: string }>()
  if (!m) throw new ApiError(404, { message: 'collaborator not found' })
  return m
}

/** setCollaboratorInfo: {privilegeLevel} → 204; the user's sockets reconnect with the new level. */
sharingApp.put('/project/:id{[0-9a-f]+}/users/:userId', async c => {
  const id = c.req.param('id')
  const { project } = await requireProject(c, id, 'owner')
  const userId = c.req.param('userId')
  const { privilegeLevel } = await jsonBody(c)
  if (!isPrivilege(privilegeLevel)) throw new ApiError(400, { message: 'invalid privilegeLevel' })
  await memberOr404(c, id, userId)
  await setMember(c.env, project, userId, privilegeLevel)
  await emitToRoom(c.env, id, 'project:collaboratorAccessLevel:changed', { userId }).catch(() => {})
  return c.body(null, 204)
})

sharingApp.delete('/project/:id{[0-9a-f]+}/users/:userId', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'owner')
  const userId = c.req.param('userId')
  await memberOr404(c, id, userId)
  await removeMember(c.env, id, userId)
  await membershipChanged(c.env, id, { members: true })
  return c.body(null, 204)
})

/** removeSelfFromProject: 204 (also for non-members, like upstream). The owner cannot leave. */
sharingApp.post('/project/:id{[0-9a-f]+}/leave', async c => {
  const id = c.req.param('id')
  const project = await getProject(c.env.DB, id)
  if (!project) throw new ApiError(404)
  if (project.owner_id === c.var.user.id) throw new ApiError(403, { message: 'the owner cannot leave the project' })
  await removeMember(c.env, id, c.var.user.id)
  await membershipChanged(c.env, id, { members: true })
  return c.body(null, 204)
})

/**
 * transferOwnership {user_id}: the new owner must be a collaborator (403 otherwise); the previous owner
 * stays as an editor (readAndWrite, no collaborator limits here). Both users' sockets reconnect.
 */
sharingApp.post('/project/:id{[0-9a-f]+}/transfer-ownership', async c => {
  const id = c.req.param('id')
  const { project } = await requireProject(c, id, 'owner')
  const toUserId = (await jsonBody(c)).user_id
  if (!isHexId(toUserId)) throw new ApiError(400, { message: 'invalid user_id' })
  if (toUserId === project.owner_id) return c.body(null, 204)
  if (!(await getUserRow(c.env.DB, toUserId))) throw new ApiError(404, { message: `user not found: ${toUserId}` })
  const m = await c.env.DB.prepare('SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ? AND pending = 0').bind(id, toUserId).first()
  if (!m) throw new ApiError(403, { message: `user ${toUserId} should be a collaborator in project ${id} prior to ownership transfer` })
  const prev = project.owner_id
  const db = c.env.DB
  await db.batch([
    db.prepare('UPDATE projects SET owner_id = ? WHERE id = ?').bind(toUserId, id),
    db.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').bind(id, toUserId),
    db
      .prepare(
        `INSERT INTO project_members (project_id, user_id, privilege, pending, created) VALUES (?, ?, 'readAndWrite', 0, ?)
         ON CONFLICT(project_id, user_id) DO UPDATE SET privilege = 'readAndWrite', pending = 0`,
      )
      .bind(id, prev, Date.now()),
  ])
  for (const userId of [toUserId, prev]) await emitToRoom(c.env, id, 'project:collaboratorAccessLevel:changed', { userId }).catch(() => {})
  await membershipChanged(c.env, id, { members: true })
  return c.body(null, 204)
})

// ---------- link sharing stays off (docs: owner/invite-only) ----------
sharingApp.get('/project/:id{[0-9a-f]+}/tokens', async c => {
  await requireProject(c, c.req.param('id'), 'read')
  return c.body(null, 403) // upstream: 403 when the link-sharing feature is off
})

// ---------- contacts (share modal autocomplete): people you share a project with ----------
sharingApp.get('/user/contacts', async c => {
  const me = c.var.user.id
  const rs = await c.env.DB.prepare(
    `WITH mine AS (
       SELECT id AS project_id FROM projects WHERE owner_id = ?1 AND deleted_at IS NULL
       UNION SELECT project_id FROM project_members WHERE user_id = ?1 AND pending = 0
     ),
     people AS (
       SELECT m.user_id AS uid FROM project_members m JOIN mine ON mine.project_id = m.project_id WHERE m.pending = 0
       UNION SELECT p.owner_id FROM projects p JOIN mine ON mine.project_id = p.id WHERE p.deleted_at IS NULL
     )
     SELECT u.id, u.email, u.first_name, u.last_name FROM people JOIN users u ON u.id = people.uid WHERE u.id != ?1 ORDER BY u.email LIMIT 200`,
  )
    .bind(me)
    .all<{ id: string; email: string; first_name: string; last_name: string }>()
  return c.json({ contacts: rs.results.map(u => ({ id: u.id, email: u.email, first_name: u.first_name, last_name: u.last_name, type: 'user' })) })
})
