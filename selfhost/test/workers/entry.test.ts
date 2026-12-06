/**
 * The self-hosted entry (selfhost/entry.ts) in front of the real Worker, as workerd runs it in Docker:
 * health + migrations, edge emulation (public origin, forged CF-Connecting-IP dropped), DEV_USER_EMAIL
 * ignored, AI without a binding answers 503 instead of failing.
 */
import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'

// the request as it arrives from the reverse proxy / the compose network, NOT on the public origin
const INTERNAL = 'http://cloudleaf:8080'
const PUBLIC = 'https://cl.example'
const SETUP_TOKEN = 'test-setup-token-0123456789'

const form = (fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC, ...headers },
  body: new URLSearchParams(fields),
})

describe('selfhost entry', () => {
  it('reports health and the applied migrations', async () => {
    const res = await SELF.fetch(`${INTERNAL}/healthz`)
    expect(res.status).toBe(200)
    const j = (await res.json()) as { status: string; migrations: number }
    expect(j.status).toBe('ok')
    expect(j.migrations).toBeGreaterThanOrEqual(13)
  })

  it('sends a fresh install to /setup-admin and never signs anyone in via DEV_USER_EMAIL', async () => {
    const res = await SELF.fetch(`${INTERNAL}/login`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/setup-admin')
    const api = await SELF.fetch(`${INTERNAL}/user/projects`)
    expect(api.status).toBe(401)
  })

  it('serves AI routes without the Workers AI binding (the app resolves providers itself; no crash)', async () => {
    const res = await SELF.fetch(`${INTERNAL}/api/cloudleaf/ai/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(res.status).toBeLessThan(500)
  })

  it('treats requests as on PUBLIC_URL: same-origin check passes, the session cookie is Secure', async () => {
    const res = await SELF.fetch(
      `${INTERNAL}/setup-admin`,
      form({ setup_token: SETUP_TOKEN, email: 'admin@example.com', first_name: 'A', last_name: 'B', password: 'correct horse battery', password2: 'correct horse battery' })
    )
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/project')
    const cookie = res.headers.get('set-cookie') ?? ''
    expect(cookie).toMatch(/^cloudleaf_session=/)
    expect(cookie).toMatch(/; Secure/)
    // a page from another origin is still refused
    const foreign = await SELF.fetch(`${INTERNAL}/login`, form({ email: 'a@b.c', password: 'x' }, { origin: 'https://evil.example' }))
    expect(foreign.status).toBe(403)
  })

  it('ignores forged CF-Connecting-IP / X-Forwarded-For (TRUST_PROXY off): login limits cannot be dodged', async () => {
    let last = 0
    for (let i = 0; i < 7; i++) {
      const ip = `198.51.100.${i + 1}`
      const res = await SELF.fetch(
        `${INTERNAL}/login`,
        form({ email: 'admin@example.com', password: `wrong-password-${i}` }, { 'cf-connecting-ip': ip, 'x-forwarded-for': ip, 'x-real-ip': ip })
      )
      last = res.status
    }
    // 5 failures per IP+account lock it; with a different forged IP per request (if honoured) it never would
    expect(last).toBe(429)
  })
})
