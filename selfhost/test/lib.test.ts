import { describe, expect, it, vi } from 'vitest'
import { cleanEnv, clientIp, gatewayContainer, insecureCookies, toWorkerRequest, withoutSecureCookies } from '../lib'

const withCf = (url: string, init: RequestInit, cf: Record<string, unknown>) => Object.assign(new Request(url, init), { cf }) as Request

describe('cleanEnv', () => {
  it('trims padded values, drops empty ones and never passes dev-login / desktop values', () => {
    const bucket = {}
    const env = cleanEnv({ APP_ORIGIN: 'https://x.example   ', ACCESS_AUD: '     ', DEV_USER_EMAIL: 'me@example.com', LOCAL_SESSION_TOKEN: 'x', BLOBS: bucket, N: 3 } as Record<string, unknown>)
    expect(env).toEqual({ APP_ORIGIN: 'https://x.example', BLOBS: bucket, N: 3 })
  })
})

describe('clientIp', () => {
  it('uses the right-most X-Forwarded-For hop only behind a trusted proxy', () => {
    const req = new Request('http://a/', { headers: { 'x-forwarded-for': '1.1.1.1, 203.0.113.9', 'x-real-ip': '9.9.9.9' } })
    expect(clientIp(req, true)).toBe('203.0.113.9')
    expect(clientIp(req, false)).toBeNull()
    expect(clientIp(new Request('http://a/', { headers: { 'x-real-ip': '2001:db8::1' } }), true)).toBe('2001:db8::1')
  })
  it('falls back to the socket peer workerd reports (addr:port)', () => {
    expect(clientIp(withCf('http://a/', {}, { clientIp: '172.18.0.1:51234' }), false)).toBe('172.18.0.1')
    expect(clientIp(withCf('http://a/', {}, { clientIp: '[::1]:51234' }), false)).toBe('::1')
    expect(clientIp(withCf('http://a/', { headers: { 'x-forwarded-for': 'junk<script>' } }, { clientIp: '10.0.0.2:1' }), true)).toBe('10.0.0.2')
  })
})

describe('toWorkerRequest', () => {
  it('moves the request onto the public origin and replaces client-sent edge headers', async () => {
    const req = new Request('http://cloudleaf:8080/project/abc?x=1', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '6.6.6.6', 'x-real-ip': '6.6.6.6', cookie: 'a=b', host: 'cloudleaf:8080' },
      body: 'hello',
    })
    const out = toWorkerRequest(req, 'https://latex.example.com', '203.0.113.5')
    expect(out.url).toBe('https://latex.example.com/project/abc?x=1')
    expect(out.headers.get('cf-connecting-ip')).toBe('203.0.113.5')
    expect(out.headers.get('x-real-ip')).toBeNull()
    expect(out.headers.get('cookie')).toBe('a=b')
    expect(await out.text()).toBe('hello')
    expect(toWorkerRequest(new Request('http://x/'), 'https://y.example', null).headers.get('cf-connecting-ip')).toBe('unknown')
  })
  it('keeps websocket upgrade headers', () => {
    const out = toWorkerRequest(new Request('http://x/socket.io/1/websocket/s', { headers: { upgrade: 'websocket', origin: 'https://y.example' } }), 'https://y.example', null)
    expect(out.headers.get('upgrade')).toBe('websocket')
    expect(out.headers.get('origin')).toBe('https://y.example')
  })
})

describe('cookies on plain-HTTP installs', () => {
  it('drops Secure only with the explicit opt-in and an http origin', () => {
    expect(insecureCookies({ APP_ORIGIN: 'http://nas.local:8080', INSECURE_HTTP_COOKIES: '1' })).toBe(true)
    expect(insecureCookies({ APP_ORIGIN: 'https://x.example', INSECURE_HTTP_COOKIES: '1' })).toBe(false)
    expect(insecureCookies({ APP_ORIGIN: 'http://nas.local:8080' })).toBe(false)
    const res = new Response('x', { headers: [['set-cookie', 'cloudleaf_session=v; Path=/; HttpOnly; SameSite=Lax; Max-Age=10; Secure'], ['set-cookie', 'b=1; Secure; Path=/']] })
    expect(withoutSecureCookies(res).headers.getSetCookie()).toEqual(['cloudleaf_session=v; Path=/; HttpOnly; SameSite=Lax; Max-Age=10', 'b=1; Path=/'])
    const plain = new Response('x')
    expect(withoutSecureCookies(plain)).toBe(plain)
  })
})


describe('gatewayContainer', () => {
  it('forwards container requests to the compile service with the shared secret', async () => {
    const seen: Request[] = []
    const fetchImpl = vi.fn(async (r: Request) => (seen.push(r), new Response('ok')))
    const c = gatewayContainer('http://compiler:8080/', 'tok', fetchImpl as unknown as typeof fetch)
    expect(c.running).toBe(true)
    await c.getTcpPort(8080).fetch(new Request('http://container/project/p/compile?x=1', { method: 'POST', body: '{}' }))
    expect(seen[0].url).toBe('http://compiler:8080/project/p/compile?x=1')
    expect(seen[0].method).toBe('POST')
    expect(seen[0].headers.get('x-cloudleaf-compile-token')).toBe('tok')
    expect(await seen[0].text()).toBe('{}')
  })
})
