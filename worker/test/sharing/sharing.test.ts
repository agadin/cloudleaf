/**
 * Project sharing (worker/src/api/routes/sharing.ts) in password mode with the real ProjectDO:
 * invites (create/list/link/resend/revoke), the invite page + accept (valid, expired, reused, wrong project,
 * email mismatch, upgrade), account signup via an admin's invite, privilege change / removal / leave /
 * transfer with their live effect on connected sockets, permission checks, link sharing disabled.
 */
import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Env } from '../../src/contracts'
import { csrfTokenFor, invalidateUserCache } from '../../src/api/auth'
import { hashPassword } from '../../src/auth/crypto'
import { createSession, ensureUser, setPassword } from '../../src/auth/store'
import { setManifestForTesting } from '../../src/pages'
import { TestClient } from '../project-do/helpers'
import { app } from './test-worker'

const ORIGIN = 'https://cl.example'
setManifestForTesting({ entrypoints: { 'pages/ide': { assets: { js: [], css: [] } } } } as never)
type U = { id: string; email: string; cookie: string; csrf: string; name: string }

async function resetDb() {
  await env.DB.batch(
    ['auth_credentials', 'auth_sessions', 'auth_tokens', 'users', 'projects', 'project_members', 'project_invites', 'entities'].map(t => env.DB.prepare(`DELETE FROM ${t}`)),
  )
  invalidateUserCache()
}

async function user(email: string, admin = false): Promise<U> {
  const first = email.split('@')[0]!
  const row = await ensureUser(env.DB, email, first[0]!.toUpperCase() + first.slice(1), 'Tester', false)
  await setPassword(env.DB, row.id, await hashPassword('irrelevant-password', 1000, 1), admin)
  const token = await createSession(env.DB, row.id, new Request(ORIGIN))
  return { id: row.id, email, cookie: `cloudleaf_session=${token}`, csrf: await csrfTokenFor(env as Env, row.id), name: row.first_name }
}

async function call(path: string, o: { as?: U; method?: string; json?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { origin: ORIGIN, ...(o.headers ?? {}) }
  if (o.as) {
    headers.cookie = o.as.cookie
    headers['x-csrf-token'] = o.as.csrf
  }
  let body: BodyInit | undefined
  if (o.json !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(o.json)
  } else if (o.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    body = new URLSearchParams(o.form)
  }
  return app.request(ORIGIN + path, { method: o.method ?? (body ? 'POST' : 'GET'), headers, body, redirect: 'manual' }, env as Env)
}
async function json<T = any>(path: string, o: Parameters<typeof call>[1] = {}): Promise<T> {
  const res = await call(path, o)
  if (!res.ok) throw new Error(`${o.method ?? 'GET'} ${path} → ${res.status} ${await res.text()}`)
  return (await res.json()) as T
}

async function newProject(owner: U, name = 'Shared paper') {
  const { project_id } = await json<{ project_id: string }>('/project/new', { as: owner, json: { projectName: name } })
  return project_id as string
}
async function invite(owner: U, projectId: string, email: string, privileges = 'readAndWrite', extra: Record<string, unknown> = {}) {
  const r = await json<{ invite: { _id: string; email: string; privileges: string } }>(`/project/${projectId}/invite`, { as: owner, json: { email, privileges, ...extra } })
  const link = await json<{ url: string }>(`/project/${projectId}/invite/${r.invite._id}/link`, { as: owner })
  return { invite: r.invite, url: link.url, path: new URL(link.url).pathname }
}
async function accept(u: U, path: string) {
  return call(`${path}/accept`, { as: u, form: { _csrf: u.csrf } })
}

async function connect(u: U, projectId: string) {
  const hs = await call(`/socket.io/1/?projectId=${projectId}&t=1`, { as: u })
  expect(hs.status).toBe(200)
  const sid = (await hs.text()).split(':')[0]
  const up = await call(`/socket.io/1/websocket/${sid}?projectId=${projectId}`, { as: u, headers: { upgrade: 'websocket' } })
  if (up.status !== 101) return { status: up.status, client: null }
  up.webSocket!.accept()
  const client = new TestClient(up.webSocket!, { id: u.id, email: u.email, firstName: u.name, lastName: 'Tester' })
  const jp = await client.waitFor(() => client.events('joinProjectResponse')[0] ?? client.events('connectionRejected')[0])
  return { status: 101, client, join: jp.name === 'joinProjectResponse' ? (jp.args[0] as { permissionsLevel: string; project: { rootDoc_id: string } }) : null }
}

let alice: U // project owner, instance admin
let bob: U
beforeEach(async () => {
  await resetDb()
  alice = await user('alice@example.com', true)
  bob = await user('bob@example.com')
})

describe('invites (owner)', () => {
  it('create / list / copy link / resend (new link) / revoke', async () => {
    const pid = await newProject(alice)
    const res = await json(`/project/${pid}/invite`, { as: alice, json: { email: 'Bob@Example.com', privileges: 'readAndWrite' } })
    expect(res).toEqual({ invite: { _id: expect.stringMatching(/^[0-9a-f]{24}$/), email: 'bob@example.com', privileges: 'readAndWrite' } })
    expect(await json(`/project/${pid}/invites`, { as: alice })).toEqual({ invites: [res.invite] })

    const link1 = await json(`/project/${pid}/invite/${res.invite._id}/link`, { as: alice })
    expect(link1.url).toMatch(new RegExp(`^${ORIGIN}/project/${pid}/invite/token/[0-9a-f]{48}$`))
    // the link is stable until regenerated
    expect((await json(`/project/${pid}/invite/${res.invite._id}/link`, { as: alice })).url).toBe(link1.url)
    // the token is not stored in clear
    const row = await env.DB.prepare('SELECT * FROM project_invites WHERE id = ?').bind(res.invite._id).first<any>()
    expect(JSON.stringify(row)).not.toContain(link1.url.split('/').pop())
    expect(row.expires_at - row.created_at).toBe(30 * 24 * 3600_000)

    expect((await call(`/project/${pid}/invite/${res.invite._id}/resend`, { as: alice, method: 'POST' })).status).toBe(201)
    const link2 = await json(`/project/${pid}/invite/${res.invite._id}/link`, { as: alice })
    expect(link2.url).not.toBe(link1.url)
    expect((await call(new URL(link1.url).pathname, { as: bob })).status).toBe(404) // old link is dead
    expect((await call(new URL(link2.url).pathname, { as: bob })).status).toBe(200)

    // inviting the same address again replaces the invite (one row per email)
    await json(`/project/${pid}/invite`, { as: alice, json: { email: 'bob@example.com', privileges: 'readOnly' } })
    expect((await json(`/project/${pid}/invites`, { as: alice })).invites).toEqual([{ _id: res.invite._id, email: 'bob@example.com', privileges: 'readOnly' }])

    expect((await call(`/project/${pid}/invite/${res.invite._id}`, { as: alice, method: 'DELETE' })).status).toBe(204)
    expect((await json(`/project/${pid}/invites`, { as: alice })).invites).toEqual([])
    expect((await call(`/project/${pid}/invite/${res.invite._id}/resend`, { as: alice, method: 'POST' })).status).toBe(404)
    expect((await call(new URL(link2.url).pathname, { as: bob })).status).toBe(404)
  })

  it('validates like upstream: self, bad email, bad privileges', async () => {
    const pid = await newProject(alice)
    expect(await json(`/project/${pid}/invite`, { as: alice, json: { email: alice.email, privileges: 'readOnly' } })).toEqual({ invite: null, error: 'cannot_invite_self' })
    const bad = await call(`/project/${pid}/invite`, { as: alice, json: { email: 'not-an-email', privileges: 'readOnly' } })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ errorReason: 'invalid_email' })
    expect((await call(`/project/${pid}/invite`, { as: alice, json: { email: 'x@example.com', privileges: 'owner' } })).status).toBe(400)
  })

  it('non-owners cannot invite, list invites, change or remove members, or transfer', async () => {
    const pid = await newProject(alice)
    const { path } = await invite(alice, pid, bob.email)
    await accept(bob, path)
    const carol = await user('carol@example.com')
    expect((await call(`/project/${pid}/invite`, { as: bob, json: { email: 'x@example.com', privileges: 'readOnly' } })).status).toBe(403)
    expect((await call(`/project/${pid}/invites`, { as: bob })).status).toBe(403)
    expect((await call(`/project/${pid}/users/${bob.id}`, { as: bob, method: 'PUT', json: { privilegeLevel: 'readAndWrite' } })).status).toBe(403)
    expect((await call(`/project/${pid}/users/${bob.id}`, { as: bob, method: 'DELETE' })).status).toBe(403)
    expect((await call(`/project/${pid}/transfer-ownership`, { as: bob, json: { user_id: bob.id } })).status).toBe(403)
    // strangers don't even see the project
    expect((await call(`/project/${pid}/invite`, { as: carol, json: { email: 'x@example.com', privileges: 'readOnly' } })).status).toBe(404)
    expect((await call(`/project/${pid}/members`, { as: carol })).status).toBe(404)
    // members can list members
    expect((await json(`/project/${pid}/members`, { as: bob })).members.map((m: any) => [m.email, m.privileges])).toEqual([[bob.email, 'readAndWrite']])
  })
})

describe('invite link: view + accept', () => {
  it('logged out → "log in to accept" page with redirect back; no signup form by default', async () => {
    const pid = await newProject(alice)
    const { path } = await invite(alice, pid, 'nobody@example.com')
    const res = await call(path, { headers: { accept: 'text/html' } })
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('Shared paper')
    expect(html).toContain(`/login?redir=${encodeURIComponent(path)}`)
    expect(html).toContain('Accounts on this Cloudleaf are created by its administrator')
    expect(html).not.toContain('/signup')
    // accepting needs a session
    expect((await call(`${path}/accept`, { form: {} })).status).toBe(401)
  })

  it('accept: member added with the invited privilege, invite consumed, project in the dashboard', async () => {
    const pid = await newProject(alice)
    const { path } = await invite(alice, pid, bob.email, 'review')
    const page = await call(path, { as: bob })
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain('Join project')
    expect(html).toContain(`action="${path}/accept"`)
    expect(html).toContain(bob.csrf)

    const res = await accept(bob, path)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe(`/project/${pid}`)
    expect((await json(`/project/${pid}/members`, { as: alice })).members).toEqual([
      { _id: bob.id, email: bob.email, first_name: 'Bob', last_name: 'Tester', privileges: 'review', signUpDate: expect.any(String) },
    ])
    expect((await json(`/project/${pid}/invites`, { as: alice })).invites).toEqual([])
    // reviewers get track changes for themselves (upstream addUserIdToProject)
    const tc = await env.DB.prepare('SELECT track_changes_json FROM projects WHERE id = ?').bind(pid).first<{ track_changes_json: string }>()
    expect(JSON.parse(tc!.track_changes_json)).toEqual({ [bob.id]: true })

    // dashboard: "Shared with you"
    const list = await json('/api/project', { as: bob, json: { filters: { sharedWithUser: true } } })
    expect(list.projects).toEqual([
      expect.objectContaining({ id: pid, name: 'Shared paper', accessLevel: 'review', source: 'invite', owner: expect.objectContaining({ email: alice.email }) }),
    ])
    expect((await json('/api/project', { as: bob, json: { filters: { ownedByUser: true } } })).projects).toEqual([])
    // editor page opens
    const editor = await call(`/project/${pid}`, { as: bob })
    expect(editor.status).toBe(200)
    const eh = await editor.text()
    expect(eh).toContain('name="ol-cloudleafSharing"')
    expect(eh).not.toContain('link-sharing')

    // reusing the link: already a member → redirected to the project; another account → invalid
    expect((await call(path, { as: bob })).headers.get('location')).toBe(`/project/${pid}`)
    const carol = await user('carol@example.com')
    expect((await call(path, { as: carol })).status).toBe(404)
    expect((await accept(carol, path)).status).toBe(404)
  })

  it('expired, wrong project, garbage tokens are invalid', async () => {
    const pid = await newProject(alice)
    const other = await newProject(alice, 'Other')
    const { path, invite: inv } = await invite(alice, pid, bob.email)
    const token = path.split('/').pop()!
    expect((await call(`/project/${other}/invite/token/${token}`, { as: bob })).status).toBe(404)
    expect((await accept(bob, `/project/${other}/invite/token/${token}`)).status).toBe(404)
    expect((await call(`/project/${pid}/invite/token/${'0'.repeat(48)}`, { as: bob })).status).toBe(404)
    await env.DB.prepare('UPDATE project_invites SET expires_at = ? WHERE id = ?').bind(Date.now() - 1, inv._id).run()
    expect((await call(path, { as: bob })).status).toBe(404)
    expect((await accept(bob, path)).status).toBe(404)
    expect((await json(`/project/${pid}/invites`, { as: alice })).invites).toEqual([]) // expired invites are not listed
    expect((await json(`/project/${pid}/members`, { as: alice })).members).toEqual([])
  })

  it('the token is the authority: an invite to another address can be accepted; existing members are upgraded, never downgraded', async () => {
    const pid = await newProject(alice)
    const a = await invite(alice, pid, 'someone-else@example.com', 'readOnly')
    expect((await accept(bob, a.path)).status).toBe(303)
    expect((await json(`/project/${pid}/members`, { as: alice })).members[0].privileges).toBe('readOnly')
    const b = await invite(alice, pid, 'third@example.com', 'readAndWrite')
    await accept(bob, b.path)
    expect((await json(`/project/${pid}/members`, { as: alice })).members[0].privileges).toBe('readAndWrite')
    const c = await invite(alice, pid, 'fourth@example.com', 'readOnly')
    await accept(bob, c.path)
    expect((await json(`/project/${pid}/members`, { as: alice })).members[0].privileges).toBe('readAndWrite')
  })

  it('admin invite with "also create an account": the link offers signup for the invited address and joins', async () => {
    const pid = await newProject(alice)
    const { path } = await invite(alice, pid, 'dave@example.com', 'readAndWrite', { cloudleafCreateAccount: true })
    const page = await (await call(path)).text()
    expect(page).toContain(`action="${path}/signup"`)
    expect(page).toContain('dave@example.com')
    // weak password → form again
    const weak = await call(`${path}/signup`, { form: { password: 'short', password2: 'short' } })
    expect(weak.status).toBe(400)
    // cross-site POST refused
    expect((await call(`${path}/signup`, { form: { password: 'long enough pw', password2: 'long enough pw' }, headers: { origin: 'https://evil.example' } })).status).toBe(403)
    const res = await call(`${path}/signup`, { form: { first_name: 'Dave', last_name: 'D', password: 'long enough pw', password2: 'long enough pw' } })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe(`/project/${pid}`)
    const cookie = /cloudleaf_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]
    const dave = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind('dave@example.com').first<{ id: string }>()
    const members = (await json(`/project/${pid}/members`, { as: alice })).members
    expect(members).toEqual([expect.objectContaining({ _id: dave!.id, email: 'dave@example.com', first_name: 'Dave', privileges: 'readAndWrite' })])
    expect((await app.request(`${ORIGIN}/project/${pid}/members`, { headers: { cookie: `cloudleaf_session=${cookie}` } }, env as Env)).status).toBe(200)
    // single use
    expect((await call(`${path}/signup`, { form: { password: 'long enough pw', password2: 'long enough pw' } })).status).toBe(404)
  })

  it('"also create an account" is ignored for non-admin owners and when the address already has an account', async () => {
    const pid = await newProject(bob) // bob is not the instance admin
    const { path } = await invite(bob, pid, 'erin@example.com', 'readOnly', { cloudleafCreateAccount: true })
    expect(await (await call(path)).text()).not.toContain('/signup')
    expect((await call(`${path}/signup`, { form: { password: 'long enough pw', password2: 'long enough pw' } })).status).toBe(404)
    const pid2 = await newProject(alice)
    const b = await invite(alice, pid2, bob.email, 'readOnly', { cloudleafCreateAccount: true })
    expect(await (await call(b.path)).text()).not.toContain('/signup')
  })
})

describe('members: live effect on connected editors', () => {
  async function shared(privileges = 'readAndWrite') {
    const pid = await newProject(alice)
    const { path } = await invite(alice, pid, bob.email, privileges)
    await accept(bob, path)
    return pid
  }

  it('downgrade to read-only: socket reconnects as readOnly; edits refused over socket and HTTP', async () => {
    const pid = await shared('readAndWrite')
    const a = await connect(alice, pid)
    const b = await connect(bob, pid)
    expect(b.join!.permissionsLevel).toBe('readAndWrite')
    const docId = b.join!.project.rootDoc_id
    // bob can edit
    const j = await b.client!.call('joinDoc', docId)
    expect(j[0]).toBeNull()
    expect(await b.client!.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 0, i: 'B' }], v: j[2] })).toEqual([])

    expect((await call(`/project/${pid}/users/${bob.id}`, { as: alice, method: 'PUT', json: { privilegeLevel: 'readOnly' } })).status).toBe(204)
    // bob's socket is disconnected (the editor reconnects); alice refetches members
    await b.client!.waitFor(() => b.client!.closed || b.client!.raw.includes('0::'))
    await a.client!.waitEvent('project:collaboratorAccessLevel:changed')
    expect(a.client!.closed).toBe(false)

    const b2 = await connect(bob, pid)
    expect(b2.join!.permissionsLevel).toBe('readOnly')
    const j2 = await b2.client!.call('joinDoc', docId)
    const err = await b2.client!.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 0, i: 'X' }], v: j2[2] })
    expect(err[0]).toMatchObject({ message: 'not authorized' })
    // HTTP writes need write access
    expect((await call(`/project/${pid}/doc`, { as: bob, json: { parent_folder_id: 'x', name: 'n.tex' } })).status).toBe(403)
    expect((await json(`/project/${pid}/members`, { as: alice })).members[0].privileges).toBe('readOnly')
    // invalid level / non-member
    expect((await call(`/project/${pid}/users/${bob.id}`, { as: alice, method: 'PUT', json: { privilegeLevel: 'owner' } })).status).toBe(400)
    expect((await call(`/project/${pid}/users/${alice.id}`, { as: alice, method: 'PUT', json: { privilegeLevel: 'readOnly' } })).status).toBe(404)
    a.client!.close()
    b2.client!.close()
  })

  it('remove: the user gets project:access:revoked, is disconnected, and loses access', async () => {
    const pid = await shared()
    const a = await connect(alice, pid)
    const b = await connect(bob, pid)
    // bob files it in a tag
    const tag = await json('/tag', { as: bob, json: { name: 'mine' } })
    await call(`/tag/${tag._id}/project/${pid}`, { as: bob, method: 'POST' })

    expect((await call(`/project/${pid}/users/${bob.id}`, { as: alice, method: 'DELETE' })).status).toBe(204)
    await b.client!.waitEvent('project:access:revoked')
    await b.client!.waitFor(() => b.client!.closed || b.client!.raw.includes('0::'))
    expect(a.client!.events('project:access:revoked')).toHaveLength(0)
    await a.client!.waitEvent('project:membership:changed')

    expect((await connect(bob, pid)).status).toBe(403) // reconnect refused
    expect((await call(`/project/${pid}`, { as: bob })).status).toBe(404)
    expect((await json('/api/project', { as: bob, json: {} })).projects).toEqual([])
    const tp = await env.DB.prepare('SELECT COUNT(*) AS n FROM tag_projects WHERE project_id = ?').bind(pid).first<{ n: number }>()
    expect(tp!.n).toBe(0)
    expect((await call(`/project/${pid}/users/${bob.id}`, { as: alice, method: 'DELETE' })).status).toBe(404)
    a.client!.close()
  })

  it('leave: members can leave (socket revoked), the owner cannot', async () => {
    const pid = await shared()
    const b = await connect(bob, pid)
    expect((await call(`/project/${pid}/leave`, { as: bob, method: 'POST' })).status).toBe(204)
    await b.client!.waitEvent('project:access:revoked')
    expect((await call(`/project/${pid}`, { as: bob })).status).toBe(404)
    expect((await call(`/project/${pid}/leave`, { as: alice, method: 'POST' })).status).toBe(403)
  })

  it('transfer ownership: new owner must be a collaborator; previous owner becomes an editor; sockets rejoin with new levels', async () => {
    const pid = await shared('readOnly')
    const carol = await user('carol@example.com')
    expect((await call(`/project/${pid}/transfer-ownership`, { as: alice, json: { user_id: carol.id } })).status).toBe(403)
    const b = await connect(bob, pid)
    expect((await call(`/project/${pid}/transfer-ownership`, { as: alice, json: { user_id: bob.id } })).status).toBe(204)
    await b.client!.waitFor(() => b.client!.closed || b.client!.raw.includes('0::'))
    const b2 = await connect(bob, pid)
    expect(b2.join!.permissionsLevel).toBe('owner')
    const a2 = await connect(alice, pid)
    expect(a2.join!.permissionsLevel).toBe('readAndWrite')
    expect((await json(`/project/${pid}/members`, { as: bob })).members.map((m: any) => [m.email, m.privileges])).toEqual([[alice.email, 'readAndWrite']])
    const listA = await json('/api/project', { as: alice, json: {} })
    expect(listA.projects[0]).toMatchObject({ id: pid, accessLevel: 'readWrite', owner: { email: bob.email } })
    // now alice is no longer allowed to manage sharing
    expect((await call(`/project/${pid}/invite`, { as: alice, json: { email: 'x@example.com', privileges: 'readOnly' } })).status).toBe(403)
    b2.client!.close()
    a2.client!.close()
  })
})

describe('link sharing stays off; contacts', () => {
  it('tokenBased access and /tokens answer 403; the editor does not offer link sharing', async () => {
    const pid = await newProject(alice)
    expect((await call(`/project/${pid}/settings/admin`, { as: alice, json: { publicAccessLevel: 'tokenBased' } })).status).toBe(403)
    expect((await call(`/project/${pid}/settings/admin`, { as: alice, json: { publicAccessLevel: 'private' } })).status).toBe(204)
    expect((await call(`/project/${pid}/tokens`, { as: alice })).status).toBe(403)
  })

  it('/user/contacts lists people you share projects with', async () => {
    const pid = await newProject(alice)
    expect((await json('/user/contacts', { as: alice })).contacts).toEqual([])
    const { path } = await invite(alice, pid, bob.email)
    await accept(bob, path)
    expect((await json('/user/contacts', { as: alice })).contacts).toEqual([{ id: bob.id, email: bob.email, first_name: 'Bob', last_name: 'Tester', type: 'user' }])
    expect((await json('/user/contacts', { as: bob })).contacts.map((c: any) => c.email)).toEqual([alice.email])
  })
})
