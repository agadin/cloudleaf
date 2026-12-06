// Settings → AI → Providers API on the Workers runtime with real D1 migrations (incl. 1300_ai_providers.sql).
import { env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateUserAiConfig } from '../../src/ai/provider-config'
import { limiter } from '../../src/ai/ratelimit'
import { setup } from '../api/helpers'

const SECRET = 'settings-test-ai-key-secret-0123'
const KEY = 'sk-ant-api03-SUPERSECRETVALUE-9876'

beforeEach(async () => {
  await env.DB.exec('DELETE FROM ai_user_features; DELETE FROM ai_user_keys; UPDATE users SET is_admin = 1;')
  invalidateUserAiConfig()
  limiter.reset()
})
afterEach(() => vi.restoreAllMocks())

describe('GET /api/cloudleaf/settings/ai-providers', () => {
  it('without AI binding or AI_PROVIDER: everything off, Workers AI unavailable, keys disabled', async () => {
    const s = setup()
    const body = await s.json('GET', '/api/cloudleaf/settings/ai-providers')
    expect(body.deployment.provider).toBe('none')
    expect(body.features.complete).toMatchObject({ provider: 'none', override: { provider: '' } })
    expect(body.providers.find((p: { id: string }) => p.id === 'workers-ai').available).toBe(false)
    expect(body.keysEnabled).toBe(false)
    expect(body.keysDisabledReason).toMatch(/AI_KEY_SECRET/)
  })

  it('Workers AI deployment defaults when the AI binding exists', async () => {
    const s = setup({ AI: { run: async () => ({}) } as never })
    const body = await s.json('GET', '/api/cloudleaf/settings/ai-providers')
    expect(body.deployment).toMatchObject({ provider: 'workers-ai', models: { complete: '@cf/test/inline', chat: '@cf/test/smart', commands: '@cf/test/smart' } })
  })
})

describe('PUT /api/cloudleaf/settings/ai-providers', () => {
  it('stores per-feature overrides and an encrypted key that is never returned', async () => {
    const s = setup({ AI_KEY_SECRET: SECRET, AI: { run: async () => ({}) } as never })
    const put = await s.json('PUT', '/api/cloudleaf/settings/ai-providers', {
      features: {
        complete: { provider: 'openai', baseUrl: 'http://localhost:11434/v1/', model: 'qwen2.5-coder:7b' },
        chat: { provider: 'anthropic', apiKey: KEY },
      },
    })
    expect(JSON.stringify(put)).not.toContain('SUPERSECRET')
    expect(put.features.complete).toMatchObject({ provider: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5-coder:7b', local: true })
    expect(put.features.chat).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5', key: { hasKey: true, source: 'user', last4: '9876' } })
    // commands shares the Anthropic endpoint → same key
    await s.json('PUT', '/api/cloudleaf/settings/ai-providers', { features: { commands: { provider: 'anthropic' } } })
    const got = await s.json('GET', '/api/cloudleaf/settings/ai-providers')
    expect(got.features.commands.key).toEqual({ hasKey: true, source: 'user', last4: '9876' })
    expect(JSON.stringify(got)).not.toContain('SUPERSECRET')
    const row = await env.DB.prepare('SELECT ciphertext FROM ai_user_keys').first<{ ciphertext: string }>()
    expect(row!.ciphertext).toMatch(/^v1\./)
    expect(row!.ciphertext).not.toContain('SUPERSECRET')

    // clearKey removes it
    const cleared = await s.json('PUT', '/api/cloudleaf/settings/ai-providers', { features: { chat: { clearKey: true } } })
    expect(cleared.features.chat.key.hasKey).toBe(false)
  })

  it('rejects keys when AI_KEY_SECRET is unset, bad schemes, and custom URLs for non-admins', async () => {
    const s = setup()
    const noSecret = await s.req('PUT', '/api/cloudleaf/settings/ai-providers', { features: { chat: { provider: 'anthropic', apiKey: KEY } } })
    expect(noSecret.status).toBe(400)
    expect(((await noSecret.json()) as { message: string }).message).toMatch(/AI_KEY_SECRET/)

    const scheme = await s.req('PUT', '/api/cloudleaf/settings/ai-providers', { features: { chat: { provider: 'openai', baseUrl: 'file:///etc/passwd' } } })
    expect(scheme.status).toBe(400)

    await env.DB.exec('UPDATE users SET is_admin = 0')
    const ssrf = await s.req('PUT', '/api/cloudleaf/settings/ai-providers', { features: { chat: { provider: 'openai', baseUrl: 'http://169.254.169.254/v1' } } })
    expect(ssrf.status).toBe(403)
    const official = await s.req('PUT', '/api/cloudleaf/settings/ai-providers', { features: { chat: { provider: 'openai', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.1-8b-instant' } } })
    expect(official.status).toBe(200)

    const s2 = setup({ AI_ALLOW_CUSTOM_ENDPOINTS: '1' })
    const custom = await s2.req('PUT', '/api/cloudleaf/settings/ai-providers', { features: { chat: { provider: 'openai', baseUrl: 'https://llm.example.org/v1' } } })
    expect(custom.status).toBe(200)

    const unknown = await s.req('PUT', '/api/cloudleaf/settings/ai-providers', { features: { nope: { provider: 'openai' } } })
    expect(unknown.status).toBe(400)
  })
})

describe('POST /api/cloudleaf/settings/ai-providers/test', () => {
  it('makes one tiny request with a draft config and reports latency; the key is not echoed', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 12, output_tokens: 1 } }), { headers: { 'content-type': 'application/json' } }),
    )
    const s = setup()
    const r = await s.json('POST', '/api/cloudleaf/settings/ai-providers/test', { feature: 'chat', provider: 'anthropic', apiKey: KEY })
    expect(r).toMatchObject({ ok: true, provider: 'anthropic', model: 'claude-sonnet-5-5', sample: 'ok' })
    expect(typeof r.latencyMs).toBe('number')
    expect(JSON.stringify(r)).not.toContain('SUPERSECRET')
    const [url, init] = f.mock.calls[0]
    expect(String(url)).toBe('https://api.anthropic.com/v1/messages')
    expect((init!.headers as Record<string, string>)['x-api-key']).toBe(KEY)
  })

  it('reports provider errors as ok:false', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"error":{"message":"invalid x-api-key"}}', { status: 401 }))
    const s = setup()
    const r = await s.json('POST', '/api/cloudleaf/settings/ai-providers/test', { feature: 'complete', provider: 'anthropic', apiKey: 'sk-wrong-key-123' })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/API key was rejected/)
  })

  it('a feature that is off reports why', async () => {
    const s = setup()
    const r = await s.json('POST', '/api/cloudleaf/settings/ai-providers/test', { feature: 'chat' })
    expect(r).toMatchObject({ ok: false, provider: 'none' })
  })
})
