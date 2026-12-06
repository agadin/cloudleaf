/**
 * Built-in password login (AUTH_MODE=password): /login, /logout, /setup-admin, /invite/:token, /reset/:token,
 * /user/password, /admin/users. In Access mode every handler here falls through (next()) so the existing
 * behaviour (Access logout redirect, 404s) is unchanged. Public (pre-login) paths are listed in
 * isPublicAuthPath and skipped by authMiddleware; their POSTs are protected by a same-origin check instead
 * of the per-user CSRF token (there is no user yet). Everything else here runs behind authMiddleware
 * (session + CSRF `_csrf` form field). See docs/AUTH.md.
 */
import { Hono, type Context, type Next } from 'hono'
import type { AppEnv, Env } from '../contracts'
import { csrfTokenFor } from '../api/auth'
import type { UserRow } from '../api/db'
import {
  renderAdminUsersPage,
  renderAuthMessagePage,
  renderChangePasswordPage,
  renderLoginPage,
  renderSetPasswordPage,
  renderSetupAdminPage,
  type AuthPageCommon,
} from '../pages/auth'
import { hashPassword, MAX_PASSWORD_LENGTH, needsRehash, passwordProblem, sha256Hex, timingSafeEqualStr, verifyPassword } from './crypto'
import { authMode, sourceUrl } from './mode'
import { readCookie, sessionFromRequest } from './session'
import {
  clearFailures,
  clientIp,
  consumeLinkToken,
  createLinkToken,
  createSession,
  deleteInvite,
  deleteSessionToken,
  deleteUserSessions,
  ensureUser,
  findLinkToken,
  findUserByEmail,
  getCredential,
  hasAdmin,
  lockedFor,
  LOGIN_PER_ACCOUNT,
  LOGIN_PER_IP,
  normEmail,
  pendingInvites,
  recordFailure,
  resolveSessionToken,
  revokeUser,
  SESSION_COOKIE,
  SESSION_MAX_AGE_MS,
  setPassword,
  SETUP_PER_IP,
  validEmail,
  type TokenKind,
} from './store'

type C = Context<AppEnv>

const isLoopback = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]'

function cookieHeader(req: Request, value: string, maxAgeS: number): string {
  const u = new URL(req.url)
  // Secure everywhere except plain-http loopback (local `wrangler dev`)
  const secure = u.protocol === 'https:' || !isLoopback(u.hostname)
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure ? '; Secure' : ''}`
}

// Exported for the project-invite signup path (api/routes/sharing.ts)
export async function startSession(c: C, userId: string, to: string): Promise<Response> {
  const token = await createSession(c.env.DB, userId, c.req.raw)
  const res = c.redirect(to, 303)
  res.headers.append('Set-Cookie', cookieHeader(c.req.raw, token, Math.floor(SESSION_MAX_AGE_MS / 1000)))
  return res
}

/** Unauthenticated POSTs: reject cross-site form posts (login CSRF) — Origin must match, or Sec-Fetch-Site must not be cross-site. */
export function sameOrigin(c: C): boolean {
  const origin = c.req.header('origin')
  const self = new URL(c.req.url).origin
  if (origin) return origin === self
  const site = c.req.header('sec-fetch-site')
  return !site || site === 'same-origin' || site === 'none'
}

/** Only local paths ("/project/…"), never "//host" or "/\host". */
export function safeRedirect(r: unknown): string {
  return typeof r === 'string' && /^\/(?![/\\])/.test(r) && r.length < 2000 ? r : '/project'
}

export async function form(c: C): Promise<Record<string, string>> {
  try {
    const fd = await c.req.raw.clone().formData()
    const out: Record<string, string> = {}
    for (const [k, v] of fd) if (typeof v === 'string') out[k] = v.slice(0, 4096)
    return out
  } catch {
    return {}
  }
}

const common = (env: Env): AuthPageCommon => ({ sourceUrl: sourceUrl(env) })
const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000))

/** Handler wrapper: password mode only, otherwise fall through to the next route (Access mode unchanged). */
const pw = (h: (c: C) => Promise<Response> | Response) => async (c: C, next: Next) => {
  if (authMode(c.env) !== 'password') return next()
  return h(c)
}

export const authApp = new Hono<AppEnv>()

// ---------- login / logout ----------
authApp.get(
  '/login',
  pw(async c => {
    if (!(await hasAdmin(c.env.DB))) return c.redirect('/setup-admin')
    const redir = c.req.query('redir')
    if (await sessionFromRequest(c.req.raw, c.env)) return c.redirect(safeRedirect(redir))
    return renderLoginPage(common(c.env), { redir: redir ? safeRedirect(redir) : null, notice: c.req.query('loggedOut') != null ? 'You have been logged out.' : null })
  }),
)

authApp.post(
  '/login',
  pw(async c => {
    if (!sameOrigin(c)) return c.text('Forbidden', 403)
    if (!(await hasAdmin(c.env.DB))) return c.redirect('/setup-admin', 303)
    const f = await form(c)
    const email = normEmail(f.email ?? '')
    const password = f.password ?? ''
    const redir = f.redir ? safeRedirect(f.redir) : null
    const ip = clientIp(c.req.raw)
    const db = c.env.DB
    const again = (error: string, status: number) => renderLoginPage(common(c.env), { email, error, redir, status })

    const locked = Math.max(await lockedFor(db, LOGIN_PER_IP, [ip]), await lockedFor(db, LOGIN_PER_ACCOUNT, [ip, email]))
    if (locked > 0) return again(`Too many failed attempts. Try again in ${minutes(locked)} minute(s).`, 429)

    const user = email && password.length <= MAX_PASSWORD_LENGTH ? await findUserByEmail(db, email) : null
    const cred = user ? await getCredential(db, user.id) : null
    const ok = await verifyPassword(password.slice(0, MAX_PASSWORD_LENGTH), cred?.password_hash ?? null)
    if (!ok || !user || !cred) {
      await recordFailure(db, LOGIN_PER_IP, [ip])
      await recordFailure(db, LOGIN_PER_ACCOUNT, [ip, email])
      return again('Incorrect email or password.', 401)
    }
    await clearFailures(db, LOGIN_PER_ACCOUNT, [ip, email])
    if (needsRehash(cred.password_hash)) await setPassword(db, user.id, await hashPassword(password))
    return startSession(c, user.id, redir ?? '/project')
  }),
)

const logout = pw(async c => {
  const token = readCookie(c.req.raw, SESSION_COOKIE)
  if (token) await deleteSessionToken(c.env.DB, token)
  const res = c.redirect('/login?loggedOut', 303)
  res.headers.append('Set-Cookie', cookieHeader(c.req.raw, '', 0))
  return res
})
authApp.get('/logout', logout)
authApp.post('/logout', logout)

// ---------- first run: /setup-admin ----------
authApp.get(
  '/setup-admin',
  pw(async c => {
    if (await hasAdmin(c.env.DB)) return c.redirect('/login')
    return renderSetupAdminPage(common(c.env), { tokenConfigured: setupTokenConfigured(c.env) })
  }),
)

const setupTokenConfigured = (env: Env) => (env.SETUP_TOKEN ?? '').trim().length >= 16

authApp.post(
  '/setup-admin',
  pw(async c => {
    if (!sameOrigin(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    if (await hasAdmin(db)) return c.redirect('/login', 303)
    if (!setupTokenConfigured(c.env)) return renderSetupAdminPage(common(c.env), { tokenConfigured: false })
    const f = await form(c)
    const email = normEmail(f.email ?? '')
    const firstName = (f.first_name ?? '').trim().slice(0, 255)
    const lastName = (f.last_name ?? '').trim().slice(0, 255)
    const again = (error: string, status: number) => renderSetupAdminPage(common(c.env), { tokenConfigured: true, email, firstName, lastName, error, status })
    const ip = clientIp(c.req.raw)

    const locked = await lockedFor(db, SETUP_PER_IP, [ip])
    if (locked > 0) return again(`Too many failed attempts. Try again in ${minutes(locked)} minute(s).`, 429)
    if (!timingSafeEqualStr((f.setup_token ?? '').trim(), c.env.SETUP_TOKEN!.trim())) {
      await recordFailure(db, SETUP_PER_IP, [ip])
      return again('The setup token is not correct.', 403)
    }
    if (!validEmail(email)) return again('Enter a valid email address.', 400)
    const problem = newPasswordProblem(f, email)
    if (problem) return again(problem, 400)

    const user = await ensureUser(db, email, firstName, lastName, true)
    if (firstName || lastName) await db.prepare('UPDATE users SET first_name = ?, last_name = ? WHERE id = ?').bind(firstName || user.first_name, lastName, user.id).run()
    await setPassword(db, user.id, await hashPassword(f.password), true)
    await clearFailures(db, SETUP_PER_IP, [ip])
    return startSession(c, user.id, '/project')
  }),
)

export function newPasswordProblem(f: Record<string, string>, email: string): string | null {
  const p = f.password ?? ''
  if (p !== (f.password2 ?? '')) return 'The passwords do not match.'
  return passwordProblem(p, email)
}

// ---------- invite + reset links ----------
const invalidLink = (c: C, kind: TokenKind) =>
  renderAuthMessagePage(common(c.env), {
    title: kind === 'invite' ? 'Invite link not valid' : 'Reset link not valid',
    message: 'This link is invalid, has expired, or was already used. Ask your Cloudleaf administrator for a new one.',
    link: { href: '/login', label: 'Go to log in' },
    status: 404,
  })

for (const kind of ['invite', 'reset'] as const) {
  authApp.get(
    `/${kind}/:token`,
    pw(async c => {
      const token = c.req.param('token') ?? ''
      const row = await findLinkToken(c.env.DB, kind, token)
      if (!row) return invalidLink(c, kind)
      return renderSetPasswordPage(common(c.env), { kind, token, email: row.email })
    }),
  )

  authApp.post(
    `/${kind}/:token`,
    pw(async c => {
      if (!sameOrigin(c)) return c.text('Forbidden', 403)
      const db = c.env.DB
      const token = c.req.param('token') ?? ''
      const row = await findLinkToken(db, kind, token)
      if (!row) return invalidLink(c, kind)
      const f = await form(c)
      const firstName = (f.first_name ?? '').trim().slice(0, 255)
      const lastName = (f.last_name ?? '').trim().slice(0, 255)
      const problem = newPasswordProblem(f, row.email)
      if (problem) return renderSetPasswordPage(common(c.env), { kind, token, email: row.email, firstName, lastName, error: problem, status: 400 })

      let userId: string
      if (kind === 'invite') {
        const existing = await findUserByEmail(db, row.email)
        if (existing && (await getCredential(db, existing.id))) {
          return renderAuthMessagePage(common(c.env), { title: 'Account exists', message: 'This email already has a Cloudleaf account. Log in instead.', link: { href: '/login', label: 'Go to log in' }, status: 409 })
        }
        const hash = await hashPassword(f.password)
        if (!(await consumeLinkToken(db, row.id))) return invalidLink(c, kind)
        const user = await ensureUser(db, row.email, firstName, lastName, false)
        if (existing && (firstName || lastName)) await db.prepare('UPDATE users SET first_name = ?, last_name = ? WHERE id = ?').bind(firstName || existing.first_name, lastName, user.id).run()
        await setPassword(db, user.id, hash, false)
        userId = user.id
      } else {
        if (!row.user_id) return invalidLink(c, kind)
        const hash = await hashPassword(f.password)
        if (!(await consumeLinkToken(db, row.id))) return invalidLink(c, kind)
        await setPassword(db, row.user_id, hash)
        await deleteUserSessions(db, row.user_id)
        userId = row.user_id
      }
      return startSession(c, userId, '/project')
    }),
  )
}

// ---------- signed in: change password ----------
authApp.get(
  '/user/password',
  pw(async c => renderChangePasswordPage(common(c.env), { email: c.var.user.email, csrfToken: await csrfTokenFor(c.env, c.var.user.id), notice: c.req.query('changed') != null ? 'Password changed.' : null })),
)

authApp.post(
  '/user/password',
  pw(async c => {
    const db = c.env.DB
    const user = c.var.user
    const f = await form(c)
    const csrfToken = await csrfTokenFor(c.env, user.id)
    const again = (error: string, status: number) => renderChangePasswordPage(common(c.env), { email: user.email, csrfToken, error, status })
    const ip = clientIp(c.req.raw)
    const locked = await lockedFor(db, LOGIN_PER_ACCOUNT, [ip, user.email])
    if (locked > 0) return again(`Too many failed attempts. Try again in ${minutes(locked)} minute(s).`, 429)
    const cred = await getCredential(db, user.id)
    if (!(await verifyPassword((f.current_password ?? '').slice(0, MAX_PASSWORD_LENGTH), cred?.password_hash ?? null))) {
      await recordFailure(db, LOGIN_PER_ACCOUNT, [ip, user.email])
      return again('Your current password is not correct.', 403)
    }
    const problem = newPasswordProblem(f, user.email)
    if (problem) return again(problem, 400)
    await setPassword(db, user.id, await hashPassword(f.password))
    const token = readCookie(c.req.raw, SESSION_COOKIE)
    await deleteUserSessions(db, user.id, token ? await sha256Hex(token) : undefined)
    return c.redirect('/user/password?changed', 303)
  }),
)

// ---------- admin: users, invites, reset links ----------
async function requireAdmin(c: C): Promise<Response | null> {
  const cred = await getCredential(c.env.DB, c.var.user.id)
  if (cred?.is_admin === 1) return null
  return renderAuthMessagePage(common(c.env), { title: 'Administrators only', message: 'Only the Cloudleaf administrator can manage users.', link: { href: '/project', label: 'Back to projects' }, status: 403 })
}

async function adminPage(c: C, extra: { generated?: { label: string; url: string }; error?: string; notice?: string; status?: number } = {}) {
  const db = c.env.DB
  const rs = await db
    .prepare(
      `SELECT u.*, c.is_admin AS cred_admin, c.user_id AS cred_user FROM users u LEFT JOIN auth_credentials c ON c.user_id = u.id
        ORDER BY (c.is_admin = 1) DESC, (c.user_id IS NOT NULL) DESC, u.email`,
    )
    .all<UserRow & { cred_admin: number | null; cred_user: string | null }>()
  const invites = await pendingInvites(db)
  return renderAdminUsersPage(common(c.env), {
    csrfToken: await csrfTokenFor(c.env, c.var.user.id),
    users: rs.results.map(u => ({
      id: u.id,
      email: u.email,
      name: `${u.first_name} ${u.last_name}`.trim(),
      isAdmin: u.cred_admin === 1,
      hasPassword: !!u.cred_user,
      lastLoggedIn: u.last_logged_in ? new Date(u.last_logged_in).toISOString() : null,
      isSelf: u.id === c.var.user.id,
    })),
    invites: invites.map(i => ({ email: i.email, expires: new Date(i.expires_at).toISOString() })),
    ...extra,
  })
}

const linkFor = (c: C, kind: TokenKind, token: string) => `${new URL(c.req.url).origin}/${kind}/${token}`

authApp.get(
  '/admin/users',
  pw(async c => (await requireAdmin(c)) ?? adminPage(c)),
)

authApp.post(
  '/admin/users/invite',
  pw(async c => {
    const denied = await requireAdmin(c)
    if (denied) return denied
    const email = normEmail((await form(c)).email ?? '')
    if (!validEmail(email)) return adminPage(c, { error: 'Enter a valid email address.', status: 400 })
    const existing = await findUserByEmail(c.env.DB, email)
    if (existing && (await getCredential(c.env.DB, existing.id))) return adminPage(c, { error: `${email} already has an account. Use “Reset link” to give them a new password.`, status: 409 })
    const token = await createLinkToken(c.env.DB, 'invite', email, null, c.var.user.id)
    return adminPage(c, { generated: { label: `Invite link for ${email} (valid 7 days, shown once):`, url: linkFor(c, 'invite', token) } })
  }),
)

authApp.post(
  '/admin/users/:id{[0-9a-f]{24}}/reset',
  pw(async c => {
    const denied = await requireAdmin(c)
    if (denied) return denied
    const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(c.req.param('id')).first<UserRow>()
    if (!user) return adminPage(c, { error: 'No such user.', status: 404 })
    const token = await createLinkToken(c.env.DB, 'reset', user.email, user.id, c.var.user.id)
    return adminPage(c, { generated: { label: `Password reset link for ${user.email} (valid 24 hours, shown once):`, url: linkFor(c, 'reset', token) } })
  }),
)

authApp.post(
  '/admin/users/:id{[0-9a-f]{24}}/revoke',
  pw(async c => {
    const denied = await requireAdmin(c)
    if (denied) return denied
    const id = c.req.param('id')!
    if (id === c.var.user.id) return adminPage(c, { error: 'You cannot remove your own access.', status: 400 })
    await revokeUser(c.env.DB, id)
    return adminPage(c, { notice: 'Access removed. Their projects are kept; a reset link restores access.' })
  }),
)

authApp.post(
  '/admin/invites/delete',
  pw(async c => {
    const denied = await requireAdmin(c)
    if (denied) return denied
    await deleteInvite(c.env.DB, (await form(c)).email ?? '')
    return adminPage(c, { notice: 'Invite cancelled.' })
  }),
)
