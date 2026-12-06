/**
 * Auth modes (worker/src/auth + worker/src/api/auth.ts): built-in password login (setup-admin gate, login,
 * rate limiting, sessions, logout, invites, reset links, password change, websocket + sync API with a
 * session cookie), Cloudflare Access mode untouched, DEV_USER_EMAIL fallback untouched.
 */
import { env } from 'cloudflare:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '../../src/contracts'
import { clearJwksCache, invalidateUserCache } from '../../src/api/auth'
import { hashPassword, needsRehash, verifyPassword } from '../../src/auth/crypto'
import { safeRedirect } from '../../src/auth/routes'
import { app } from './test-worker'

const ORIGIN = 'https://cl.example'
const ADMIN = { email: 'admin@example.com', password: 'correct horse battery' }
const SETUP_TOKEN = 'test-setup-token-0123456789'

const E = (o: Partial<Env> = {}) => ({ ...env, ...o }) as Env

async function call(path: string, init: RequestInit = {}, o: Partial<Env> = {}) {
  return app.request(ORIGIN + path, init, E(o))
}

function post(path: string, fields: Record<string, string>, opts: { cookie?: string; origin?: string | null; ip?: string; env?: Partial<Env> } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': opts.ip ?? '203.0.113.1' }
  if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN
  if (opts.cookie) headers.cookie = opts.cookie
  return call(path, { method: 'POST', headers, body: new URLSearchParams(fields) }, opts.env)
}

function sessionCookie(res: Response): string {
  const sc = res.headers.get('set-cookie') ?? ''
  const m = /cloudleaf_session=([^;]*)/.exec(sc)
  if (!m || !m[1]) throw new Error(`no session cookie in ${res.status} response: ${sc}`)
  return `cloudleaf_session=${m[1]}`
}

const get = (path: string, cookie?: string, extra: Record<string, string> = {}, o: Partial<Env> = {}) =>
  call(path, { headers: { ...(cookie ? { cookie } : {}), ...extra } }, o)

async function resetDb() {
  await env.DB.batch(
    ['auth_credentials', 'auth_sessions', 'auth_tokens', 'auth_rate_limits', 'users', 'projects'].map(t => env.DB.prepare(`DELETE FROM ${t}`)),
  )
  invalidateUserCache()
}

async function setupAdmin(): Promise<string> {
  const res = await post('/setup-admin', { setup_token: SETUP_TOKEN, email: ADMIN.email, first_name: 'Ada', last_name: 'Admin', password: ADMIN.password, password2: ADMIN.password })
  expect(res.status).toBe(303)
  expect(res.headers.get('location')).toBe('/project')
  return sessionCookie(res)
}

async function login(email: string, password: string, ip = '203.0.113.1') {
  return post('/login', { email, password }, { ip })
}

async function csrfFor(cookie: string): Promise<string> {
  const res = await get('/api/cloudleaf/sync/session', cookie)
  expect(res.status).toBe(200)
  return ((await res.json()) as { csrfToken: string }).csrfToken
}

beforeEach(resetDb)

describe('password hashing', () => {
  it('hashes with 100k × 6 chained PBKDF2 rounds, verifies, rejects wrong passwords and garbage', async () => {
    const h = await hashPassword('s3cret-password')
    expect(h).toMatch(/^pbkdf2-sha256\$100000x6\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/)
    expect(await verifyPassword('s3cret-password', h)).toBe(true)
    expect(await verifyPassword('s3cret-passwore', h)).toBe(false)
    expect(await verifyPassword('anything', null)).toBe(false)
    expect(await verifyPassword('anything', 'plain')).toBe(false)
    expect(needsRehash(h)).toBe(false)
    expect(needsRehash(await hashPassword('x', 1000, 1))).toBe(true)
    expect(await hashPassword('same')).not.toBe(await hashPassword('same')) // per-user salt
  })

  it('only redirects to local paths', () => {
    expect(safeRedirect('/project/abc?x=1')).toBe('/project/abc?x=1')
    for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', '', undefined]) expect(safeRedirect(bad)).toBe('/project')
  })
})

describe('first run: /setup-admin', () => {
  it('sends /login and protected pages to /setup-admin while there is no admin', async () => {
    let res = await get('/login')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/setup-admin')
    res = await get('/project', undefined, { accept: 'text/html' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
    res = await get('/setup-admin')
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('Setup token')
    expect(html).toContain('Source code') // AGPL §13 link on pre-login pages
  })

  it('refuses a wrong setup token (and rate-limits guessing), accepts the right one once', async () => {
    const res = await post('/setup-admin', { setup_token: 'wrong-token-wrong-token', email: ADMIN.email, password: ADMIN.password, password2: ADMIN.password })
    expect(res.status).toBe(403)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM auth_credentials').first('n')).toBe(0)
    for (let i = 0; i < 10; i++) await post('/setup-admin', { setup_token: 'nope', email: ADMIN.email }, { ip: '198.51.100.9' })
    const locked = await post('/setup-admin', { setup_token: SETUP_TOKEN, email: ADMIN.email, password: ADMIN.password, password2: ADMIN.password }, { ip: '198.51.100.9' })
    expect(locked.status).toBe(429)

    const cookie = await setupAdmin()
    const me = await get('/user/personal_info', cookie)
    expect(me.status).toBe(200)
    expect(((await me.json()) as any).email).toBe(ADMIN.email)
    // closed afterwards: the page redirects and a second POST (even with the token) creates nothing
    expect((await get('/setup-admin')).headers.get('location')).toBe('/login')
    const again = await post('/setup-admin', { setup_token: SETUP_TOKEN, email: 'mallory@example.com', password: 'mallory-password', password2: 'mallory-password' })
    expect(again.status).toBe(303)
    expect(again.headers.get('location')).toBe('/login')
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'mallory@example.com'").first('n')).toBe(0)
  })

  it('is unavailable without a SETUP_TOKEN secret', async () => {
    const res = await post('/setup-admin', { setup_token: '', email: ADMIN.email, password: ADMIN.password, password2: ADMIN.password }, { env: { SETUP_TOKEN: '' } })
    expect(res.status).toBe(503)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM auth_credentials').first('n')).toBe(0)
  })

  it('validates the password and rejects cross-site posts', async () => {
    const short = await post('/setup-admin', { setup_token: SETUP_TOKEN, email: ADMIN.email, password: 'short', password2: 'short' })
    expect(short.status).toBe(400)
    const mismatch = await post('/setup-admin', { setup_token: SETUP_TOKEN, email: ADMIN.email, password: ADMIN.password, password2: ADMIN.password + 'x' })
    expect(mismatch.status).toBe(400)
    const cross = await post('/setup-admin', { setup_token: SETUP_TOKEN, email: ADMIN.email, password: ADMIN.password, password2: ADMIN.password }, { origin: 'https://evil.example' })
    expect(cross.status).toBe(403)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM auth_credentials').first('n')).toBe(0)
  })
})

describe('login / logout / sessions', () => {
  it('logs in with the right password and sets a HttpOnly Secure SameSite=Lax cookie', async () => {
    await setupAdmin()
    const res = await login('ADMIN@example.com ', ADMIN.password)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/project')
    const sc = res.headers.get('set-cookie')!
    expect(sc).toMatch(/HttpOnly/)
    expect(sc).toMatch(/Secure/)
    expect(sc).toMatch(/SameSite=Lax/)
    expect(sc).toMatch(/Path=\//)
    const cookie = sessionCookie(res)
    // the DB holds only a hash of the cookie value
    const token = cookie.split('=')[1]
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE id = ?').bind(token).first('n')).toBe(0)
    expect((await get('/user/personal_info', cookie)).status).toBe(200)
  })

  it('gives the same answer for an unknown email and a wrong password (no enumeration)', async () => {
    await setupAdmin()
    const wrongPw = await login(ADMIN.email, 'wrong password!!')
    const unknown = await login('nobody@example.com', 'wrong password!!')
    expect(wrongPw.status).toBe(401)
    expect(unknown.status).toBe(401)
    const a = (await wrongPw.text()).replace(/value="[^"]*"/g, '')
    const b = (await unknown.text()).replace(/value="[^"]*"/g, '')
    expect(a).toBe(b)
    expect(a).toContain('Incorrect email or password.')
    expect(wrongPw.headers.get('set-cookie')).toBeNull()
  })

  it('redirects back to ?redir after login (local paths only)', async () => {
    await setupAdmin()
    const page = await get('/project/0123456789abcdef01234567?x=1', undefined, { accept: 'text/html' })
    expect(page.headers.get('location')).toBe('/login?redir=%2Fproject%2F0123456789abcdef01234567%3Fx%3D1')
    const ok = await post('/login', { email: ADMIN.email, password: ADMIN.password, redir: '/project/0123456789abcdef01234567?x=1' })
    expect(ok.headers.get('location')).toBe('/project/0123456789abcdef01234567?x=1')
    const evil = await post('/login', { email: ADMIN.email, password: ADMIN.password, redir: '//evil.example/' })
    expect(evil.headers.get('location')).toBe('/project')
  })

  it('rate-limits per IP+email: the 6th attempt is refused even with the right password; other IPs unaffected', async () => {
    await setupAdmin()
    for (let i = 0; i < 5; i++) expect((await login(ADMIN.email, `bad password ${i}`, '192.0.2.7')).status).toBe(401)
    const blocked = await login(ADMIN.email, ADMIN.password, '192.0.2.7')
    expect(blocked.status).toBe(429)
    expect(await blocked.text()).toContain('Too many failed attempts')
    expect((await login(ADMIN.email, ADMIN.password, '192.0.2.8')).status).toBe(303)
    // lock expires
    await env.DB.prepare('UPDATE auth_rate_limits SET locked_until = 1, window_start = 1').run()
    expect((await login(ADMIN.email, ADMIN.password, '192.0.2.7')).status).toBe(303)
  })

  it('rejects cross-site login posts (login CSRF)', async () => {
    await setupAdmin()
    expect((await post('/login', { email: ADMIN.email, password: ADMIN.password }, { origin: 'https://evil.example' })).status).toBe(403)
    // no Origin header but a cross-site fetch-metadata header
    const res = await call('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'cross-site' }, body: new URLSearchParams({ email: ADMIN.email, password: ADMIN.password }) })
    expect(res.status).toBe(403)
  })

  it('expires sessions (absolute and idle) and rejects unknown cookies', async () => {
    const cookie = await setupAdmin()
    expect((await get('/user/personal_info', cookie)).status).toBe(200)
    expect((await get('/user/personal_info', 'cloudleaf_session=forged')).status).toBe(401)
    await env.DB.prepare('UPDATE auth_sessions SET expires_at = ?').bind(Date.now() - 1).run()
    expect((await get('/user/personal_info', cookie)).status).toBe(401)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM auth_sessions').first('n')).toBe(0) // deleted on sight

    const c2 = sessionCookie(await login(ADMIN.email, ADMIN.password))
    await env.DB.prepare('UPDATE auth_sessions SET last_seen_at = ?').bind(Date.now() - 15 * 24 * 3600_000).run()
    expect((await get('/user/personal_info', c2)).status).toBe(401)
  })

  it('logs out (POST with CSRF from the navbar form, or GET from Settings) and the cookie stops working', async () => {
    const cookie = await setupAdmin()
    const csrf = await csrfFor(cookie)
    expect((await post('/logout', {}, { cookie })).status).toBe(403) // CSRF token required
    const out = await post('/logout', { _csrf: csrf }, { cookie })
    expect(out.status).toBe(303)
    expect(out.headers.get('location')).toBe('/login?loggedOut')
    expect(out.headers.get('set-cookie')).toMatch(/cloudleaf_session=;.*Max-Age=0/)
    expect((await get('/user/personal_info', cookie)).status).toBe(401)

    const c2 = sessionCookie(await login(ADMIN.email, ADMIN.password))
    expect((await get('/logout', c2)).status).toBe(303)
    expect((await get('/user/personal_info', c2)).status).toBe(401)
  })

  it('requires the CSRF token on API writes with a session (existing csrf middleware)', async () => {
    const cookie = await setupAdmin()
    const body = JSON.stringify({ projectName: 'csrf' })
    const bad = await call('/project/new', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body })
    expect(bad.status).toBe(403)
    const ok = await call('/project/new', { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': await csrfFor(cookie) }, body })
    expect(ok.status).toBe(200)
  })

  it('ignores DEV_USER_EMAIL and Access headers in password mode', async () => {
    await setupAdmin()
    expect((await get('/user/personal_info', undefined, {}, { DEV_USER_EMAIL: 'dev@example.com' })).status).toBe(401)
    expect((await get('/user/personal_info', undefined, { 'cf-access-jwt-assertion': 'x.y.z' })).status).toBe(401)
  })
})

describe('invites, reset links, password change', () => {
  async function adminInvite(cookie: string, email: string): Promise<string> {
    const res = await post('/admin/users/invite', { _csrf: await csrfFor(cookie), email }, { cookie })
    expect(res.status).toBe(200)
    const m = /id="generated-link">([^<]+)</.exec(await res.text())
    expect(m).not.toBeNull()
    return new URL(m![1]).pathname
  }

  it('admin invites a user; the link creates the account once; the new user is not an admin', async () => {
    const admin = await setupAdmin()
    const path = await adminInvite(admin, 'Bob@Example.com')
    expect(path).toMatch(/^\/invite\/[A-Za-z0-9_-]{43}$/)
    const page = await get(path)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('bob@example.com')

    const accept = await post(path, { first_name: 'Bob', last_name: 'B', password: 'bobs password 1', password2: 'bobs password 1' })
    expect(accept.status).toBe(303)
    const bob = sessionCookie(accept)
    const me = (await (await get('/user/personal_info', bob)).json()) as any
    expect(me.email).toBe('bob@example.com')
    expect(me.first_name).toBe('Bob')

    // single use
    expect((await get(path)).status).toBe(404)
    expect((await post(path, { password: 'another password', password2: 'another password' })).status).toBe(404)
    // can log in; cannot administer
    expect((await login('bob@example.com', 'bobs password 1')).status).toBe(303)
    expect((await get('/admin/users', bob)).status).toBe(403)
    expect((await post('/admin/users/invite', { _csrf: await csrfFor(bob), email: 'eve@example.com' }, { cookie: bob })).status).toBe(403)
    // the user shows up for the admin
    const list = await (await get('/admin/users', admin)).text()
    expect(list).toContain('bob@example.com')
  })

  it('expired and forged invite links are rejected', async () => {
    const admin = await setupAdmin()
    const path = await adminInvite(admin, 'carol@example.com')
    await env.DB.prepare('UPDATE auth_tokens SET expires_at = ?').bind(Date.now() - 1).run()
    expect((await get(path)).status).toBe(404)
    expect((await post(path, { password: 'carols password', password2: 'carols password' })).status).toBe(404)
    expect((await get('/invite/' + 'A'.repeat(43))).status).toBe(404)
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'carol@example.com'").first('n')).toBe(0)
  })

  it('admin reset link sets a new password and signs out the user everywhere', async () => {
    const admin = await setupAdmin()
    const inv = await adminInvite(admin, 'dan@example.com')
    const dan = sessionCookie(await post(inv, { password: 'dans old password', password2: 'dans old password' }))
    const danId = (await env.DB.prepare("SELECT id FROM users WHERE email = 'dan@example.com'").first('id')) as string

    const res = await post(`/admin/users/${danId}/reset`, { _csrf: await csrfFor(admin) }, { cookie: admin })
    expect(res.status).toBe(200)
    const resetPath = new URL(/id="generated-link">([^<]+)</.exec(await res.text())![1]).pathname
    expect(resetPath).toMatch(/^\/reset\//)
    const done = await post(resetPath, { password: 'dans new password', password2: 'dans new password' })
    expect(done.status).toBe(303)
    expect((await get('/user/personal_info', dan)).status).toBe(401) // old session revoked
    expect((await login('dan@example.com', 'dans old password')).status).toBe(401)
    expect((await login('dan@example.com', 'dans new password')).status).toBe(303)
    expect((await get(resetPath)).status).toBe(404) // single use
  })

  it('admin can remove access (projects kept) and the user cannot log in', async () => {
    const admin = await setupAdmin()
    const inv = await adminInvite(admin, 'erin@example.com')
    const erin = sessionCookie(await post(inv, { password: 'erins password', password2: 'erins password' }))
    const erinId = (await env.DB.prepare("SELECT id FROM users WHERE email = 'erin@example.com'").first('id')) as string
    expect((await post(`/admin/users/${erinId}/revoke`, { _csrf: await csrfFor(admin) }, { cookie: admin })).status).toBe(200)
    expect((await get('/user/personal_info', erin)).status).toBe(401)
    expect((await login('erin@example.com', 'erins password')).status).toBe(401)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').bind(erinId).first('n')).toBe(1)
  })

  it('changes the password with the current one; other sessions are signed out, this one stays', async () => {
    const a1 = await setupAdmin()
    const a2 = sessionCookie(await login(ADMIN.email, ADMIN.password))
    const csrf = await csrfFor(a1)
    const wrong = await post('/user/password', { _csrf: csrf, current_password: 'not it at all', password: 'brand new password', password2: 'brand new password' }, { cookie: a1 })
    expect(wrong.status).toBe(403)
    const ok = await post('/user/password', { _csrf: csrf, current_password: ADMIN.password, password: 'brand new password', password2: 'brand new password' }, { cookie: a1 })
    expect(ok.status).toBe(303)
    expect((await get('/user/personal_info', a1)).status).toBe(200)
    expect((await get('/user/personal_info', a2)).status).toBe(401)
    expect((await login(ADMIN.email, 'brand new password')).status).toBe(303)
  })
})

describe('websocket + sync API with a session cookie', () => {
  it('socket.io handshake and websocket upgrade accept the session; no cookie → refused', async () => {
    const cookie = await setupAdmin()
    const created = await call('/project/new', { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': await csrfFor(cookie) }, body: JSON.stringify({ projectName: 'WS' }) })
    const { project_id } = (await created.json()) as { project_id: string }

    const hs = await get(`/socket.io/1/?projectId=${project_id}&t=1`, cookie)
    expect(hs.status).toBe(200)
    const sid = (await hs.text()).split(':')[0]
    expect((await get(`/socket.io/1/?projectId=${project_id}&t=1`)).status).toBe(401)

    const up = await get(`/socket.io/1/websocket/${sid}?projectId=${project_id}`, cookie, { upgrade: 'websocket' })
    expect(up.status).toBe(101)
    const ws = up.webSocket!
    ws.accept()
    const first = await new Promise<string>(resolve => ws.addEventListener('message', e => resolve(String(e.data)), { once: true }))
    expect(first.startsWith('1::')).toBe(true) // socket.io 0.9 connect frame
    ws.close()

    const noCookie = await get(`/socket.io/1/websocket/${sid}?projectId=${project_id}`, undefined, { upgrade: 'websocket' })
    expect(noCookie.status).toBe(401)
  })

  it('the desktop sync API accepts any valid session cookie', async () => {
    const cookie = await setupAdmin()
    const s = await get('/api/cloudleaf/sync/session', cookie)
    expect(s.status).toBe(200)
    const body = (await s.json()) as any
    expect(body.user.email).toBe(ADMIN.email)
    expect(body.authCookies).toEqual(['cloudleaf_session']) // what the desktop app must keep
    expect((await get('/api/cloudleaf/sync/projects', cookie)).status).toBe(200)
    expect((await get('/api/cloudleaf/sync/projects')).status).toBe(401)
  })
})

describe('Access mode (default) is untouched', () => {
  const team = 'https://team.cloudflareaccess.com'
  const aud = 'test-aud-tag'
  afterEach(() => {
    vi.restoreAllMocks()
    clearJwksCache()
  })

  async function mockJwks() {
    const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true })
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
    const realFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === `${team}/cdn-cgi/access/certs`) return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'content-type': 'application/json' } })
      return realFetch(input, init)
    })
    return (email: string) =>
      new SignJWT({ email }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(team).setAudience(aud).setIssuedAt().setExpirationTime('5m').sign(privateKey)
  }

  for (const mode of [undefined, '', 'access', 'ACCESS', 'typo']) {
    it(`AUTH_MODE=${JSON.stringify(mode)}: Access JWT works, session cookies and password pages are ignored`, async () => {
      const cookie = await setupAdmin() // a password session exists in the DB
      const sign = await mockJwks()
      const o: Partial<Env> = { AUTH_MODE: mode, ACCESS_AUD: aud, ACCESS_TEAM_DOMAIN: team, DEV_USER_EMAIL: 'ignored@example.com' }
      const jwt = await sign('owner@example.com')
      const ok = await get('/user/personal_info', undefined, { 'cf-access-jwt-assertion': jwt }, o)
      expect(ok.status).toBe(200)
      expect(((await ok.json()) as any).email).toBe('owner@example.com')
      expect((await get('/user/personal_info', cookie, {}, o)).status).toBe(403)
      // /login and /setup-admin are not served; /logout still goes to Access
      const loginPage = await get('/login', undefined, { 'cf-access-jwt-assertion': jwt }, o)
      expect(await loginPage.text()).not.toContain('Log in to Cloudleaf')
      const out = await get('/logout', undefined, { 'cf-access-jwt-assertion': jwt }, o)
      expect(out.headers.get('location')).toBe('/cdn-cgi/access/logout')
      expect((await get('/setup-admin', undefined, {}, o)).status).toBe(403)
    })
  }

  it('DEV_USER_EMAIL fallback (ACCESS_AUD empty) still works — local dev and the desktop app', async () => {
    const o: Partial<Env> = { AUTH_MODE: undefined, ACCESS_AUD: '', DEV_USER_EMAIL: 'Dev@Example.com' }
    const res = await get('/user/personal_info', undefined, {}, o)
    expect(res.status).toBe(200)
    expect(((await res.json()) as any).email).toBe('dev@example.com')
    expect((await get('/api/cloudleaf/sync/session', undefined, {}, o)).status).toBe(200)
    // and with neither Access nor a dev email: 403, as before
    expect((await get('/user/personal_info', undefined, {}, { AUTH_MODE: 'access', ACCESS_AUD: '', DEV_USER_EMAIL: '' })).status).toBe(403)
  })
})
