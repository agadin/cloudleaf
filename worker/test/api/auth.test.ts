import { env } from 'cloudflare:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearJwksCache, normalisePath } from '../../src/api/auth'
import { setup, testApp } from './helpers'

describe('auth: dev mode', () => {
  it('uses DEV_USER_EMAIL when ACCESS_AUD is empty and upserts a stable 24-hex user id', async () => {
    const { req } = setup()
    const r1 = await req('GET', '/user/personal_info')
    expect(r1.status).toBe(200)
    const u1 = (await r1.json()) as any
    expect(u1.email).toBe('dev@example.com')
    expect(u1.id).toMatch(/^[0-9a-f]{24}$/)
    const { req: req2 } = setup()
    const u2 = (await (await req2('GET', '/user/personal_info')).json()) as any
    expect(u2.id).toBe(u1.id)
  })

  it('403s when neither Access nor a dev email is configured', async () => {
    const { req } = setup({ DEV_USER_EMAIL: '' })
    expect((await req('GET', '/user/personal_info')).status).toBe(403)
  })
})

describe('auth: CSRF', () => {
  it('rejects non-GET without a valid X-Csrf-Token, accepts with it', async () => {
    const s = setup()
    const bad = await testApp.request('/spelling/learn', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Csrf-Token': 'nope' }, body: JSON.stringify({ word: 'foo' }) }, s.env)
    expect(bad.status).toBe(403)
    const none = await testApp.request('/spelling/learn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ word: 'foo' }) }, s.env)
    expect(none.status).toBe(403)
    const ok = await s.req('POST', '/spelling/learn', { word: 'foo' })
    expect(ok.status).toBe(204)
  })

  it('accepts the `_csrf` form field', async () => {
    const s = setup()
    const fd = new FormData()
    fd.set('_csrf', await s.token())
    fd.set('word', 'x')
    const res = await testApp.request('/error/client', { method: 'POST', body: fd }, s.env)
    expect(res.status).toBe(204)
  })

  it('exempts /internal/* from auth (signed URL check instead)', async () => {
    const s = setup({ DEV_USER_EMAIL: '' })
    const res = await testApp.request('/internal/blob/' + 'a'.repeat(40), {}, s.env)
    expect(res.status).toBe(403) // bad signature, not an auth failure
    expect(await res.text()).not.toBe('Forbidden')
  })
})

describe('auth: path normaliser', () => {
  it('maps /Project/... to /project/...', async () => {
    expect(normalisePath('/Project/abc/doc/x/download')).toBe('/project/abc/doc/x/download')
    expect(normalisePath('/project/abc')).toBeNull()
    expect(normalisePath('/socket.io/1/')).toBeNull()
    const s = setup()
    const res = await s.req('GET', '/User/personal_info')
    expect(res.status).toBe(200)
  })
})

describe('auth: Cloudflare Access JWT', () => {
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
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === `${team}/cdn-cgi/access/certs`) return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'content-type': 'application/json' } })
      return realFetch(input, init)
    })
    const sign = (claims: Record<string, unknown>, opts: { aud?: string; iss?: string; exp?: string } = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(opts.iss ?? team)
        .setAudience(opts.aud ?? aud)
        .setIssuedAt()
        .setExpirationTime(opts.exp ?? '1h')
        .sign(privateKey)
    return { sign, spy }
  }

  it('accepts a valid token from the team JWKS and upserts the user by email', async () => {
    const { sign, spy } = await mockJwks()
    const s = setup({ ACCESS_AUD: aud, ACCESS_TEAM_DOMAIN: team, DEV_USER_EMAIL: 'ignored@example.com' })
    const token = await sign({ email: 'Alice@Example.com' })
    const res = await testApp.request('/user/personal_info', { headers: { 'Cf-Access-Jwt-Assertion': token } }, s.env)
    expect(res.status).toBe(200)
    expect(((await res.json()) as any).email).toBe('alice@example.com')
    expect(spy).toHaveBeenCalled()
    const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind('alice@example.com').first<{ id: string }>()
    expect(row?.id).toMatch(/^[0-9a-f]{24}$/)
  })

  it('rejects wrong audience, wrong issuer, expired and missing tokens', async () => {
    const { sign } = await mockJwks()
    const s = setup({ ACCESS_AUD: aud, ACCESS_TEAM_DOMAIN: team })
    const get = (h: Record<string, string>) => testApp.request('/user/personal_info', { headers: h }, s.env)
    expect((await get({ 'Cf-Access-Jwt-Assertion': await sign({ email: 'a@b.c' }, { aud: 'other' }) })).status).toBe(403)
    expect((await get({ 'Cf-Access-Jwt-Assertion': await sign({ email: 'a@b.c' }, { iss: 'https://evil.example' }) })).status).toBe(403)
    expect((await get({ 'Cf-Access-Jwt-Assertion': await sign({ email: 'a@b.c' }, { exp: '-1h' }) })).status).toBe(403)
    expect((await get({})).status).toBe(403)
    // and the dev fallback is NOT honoured when ACCESS_AUD is set
    expect((await get({})).status).toBe(403)
  })
})
