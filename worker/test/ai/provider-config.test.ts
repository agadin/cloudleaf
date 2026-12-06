// Per-feature provider resolution, SSRF guard, key encryption, and the routes running on a non-Workers-AI provider.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv, Env } from '../../src/contracts'
import {
  allowedWithoutPrivilege,
  deploymentProvider,
  invalidateUserAiConfig,
  isLocalUrl,
  normalizeBaseUrl,
  providerFor,
  resolveFeature,
  type UserAiConfig,
} from '../../src/ai/provider-config'
import { decryptApiKey, encryptApiKey, AiKeySecretMissingError } from '../../src/ai/key-crypto'
import { modelFor } from '../../src/ai/helpers'
import { aiApp, inlineCache } from '../../src/ai/routes'
import { cooldown, limiter } from '../../src/ai/ratelimit'
import { providerCostMicroUsd } from '../../src/ai/tokens'
import type { CompleteResponse, UsageResponse } from '../../src/ai/shared'
import { createFakeD1 } from './helpers/fake-d1.js'

const mig = (f: string) => decodeURIComponent(new URL(`../../migrations/${f}`, import.meta.url).pathname)
const SECRET = 'test-ai-key-secret-0123456789'
const USER = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const empty: UserAiConfig = { features: {}, keys: [] }
const fakeAi = { run: vi.fn() } as unknown as Ai
const envOf = (o: Record<string, unknown>) => o as unknown as Env

afterEach(() => invalidateUserAiConfig())

describe('resolution with no new configuration (owner deployment)', () => {
  it('is Workers AI with exactly the previous models', () => {
    const env = envOf({ AI: fakeAi })
    expect(deploymentProvider(env)).toBe('workers-ai')
    expect(resolveFeature(env, 'complete', empty)).toMatchObject({ provider: 'workers-ai', model: '@cf/zai-org/glm-4.7-flash', baseUrl: '', keySource: 'none' })
    expect(resolveFeature(env, 'chat', empty).model).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1017')
    expect(resolveFeature(env, 'commands', empty).model).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1017')
    const withVars = envOf({ AI: fakeAi, AI_MODEL_INLINE: '@cf/a', AI_MODEL_SMART: '@cf/b' })
    expect([modelFor(withVars, 'inline'), modelFor(withVars, 'command'), modelFor(withVars, 'fix'), modelFor(withVars, 'chat')]).toEqual(['@cf/a', '@cf/b', '@cf/b', '@cf/b'])
    // new per-feature vars refine the old ones
    expect(resolveFeature(envOf({ AI: fakeAi, AI_MODEL_SMART: '@cf/b', AI_MODEL_CHAT: '@cf/c' }), 'chat', empty).model).toBe('@cf/c')
  })

  it('providerFor returns the Workers AI provider without touching fetch', async () => {
    const run = vi.fn().mockResolvedValue({ choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } })
    const env = envOf({ AI: { run }, AI_GATEWAY_ID: 'gw', DB: createFakeD1([mig('0100_ai_usage.sql')]) })
    const r = await providerFor(env, USER, 'chat')
    expect(r.ai?.id).toBe('workers-ai')
    expect(await r.ai!.complete([{ role: 'user', content: 'x' }], { maxTokens: 5, cacheTtl: 60 })).toEqual({ text: 'hi', usage: { inputTokens: 3, outputTokens: 1, cachedInputTokens: 0 } })
    expect(run.mock.calls[0][0]).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1017')
    expect(run.mock.calls[0][2]).toMatchObject({ gateway: { id: 'gw', cacheTtl: 60 } })
  })

  it('without the AI binding and AI_PROVIDER, AI is disabled (no crash)', async () => {
    const env = envOf({ DB: createFakeD1([]) })
    expect(deploymentProvider(env)).toBe('none')
    const r = await providerFor(env, USER, 'complete')
    expect(r.ai).toBeNull()
    expect(r.error).toMatchObject({ code: 'ai_disabled', status: 503 })
    // the Mac app proxies Workers AI to the cloud
    expect(deploymentProvider(envOf({ CLOUD_AI_PROXY: 'http://127.0.0.1:9' }))).toBe('workers-ai')
  })
})

describe('deployment providers', () => {
  it('AI_PROVIDER=anthropic → Claude defaults per feature, deployment key for the official URL', () => {
    const env = envOf({ AI_PROVIDER: 'anthropic', AI_API_KEY: 'sk-ant-deploy' })
    expect(resolveFeature(env, 'complete', empty)).toMatchObject({ provider: 'anthropic', model: 'claude-haiku-5-5', baseUrl: 'https://api.anthropic.com/v1', keySource: 'deployment' })
    expect(resolveFeature(env, 'chat', empty).model).toBe('claude-sonnet-5-5')
    expect(resolveFeature(envOf({ AI_PROVIDER: 'anthropic', AI_MODEL_CHAT: 'claude-opus-5-5' }), 'chat', empty).model).toBe('claude-opus-5-5')
  })

  it('per-feature user override: Ollama for autocomplete, deployment Anthropic for chat', () => {
    const env = envOf({ AI_PROVIDER: 'anthropic', AI_API_KEY: 'sk-ant-deploy' })
    const cfg: UserAiConfig = { features: { complete: { provider: 'openai', baseUrl: 'http://localhost:11434/v1/', model: 'qwen2.5-coder:7b' } }, keys: [] }
    expect(resolveFeature(env, 'complete', cfg)).toMatchObject({ provider: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5-coder:7b', local: true, keySource: 'none' })
    expect(resolveFeature(env, 'chat', cfg)).toMatchObject({ provider: 'anthropic', keySource: 'deployment' })
  })

  it('a draft (Test before Save) with another provider does not inherit the stored URL/model', () => {
    const env = envOf({ AI: fakeAi })
    const cfg: UserAiConfig = { features: { chat: { provider: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'llama3' } }, keys: [] }
    expect(resolveFeature(env, 'chat', cfg, { provider: 'anthropic' })).toMatchObject({ baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5' })
    expect(resolveFeature(env, 'chat', cfg, { provider: '' })).toMatchObject({ provider: 'workers-ai', model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017' })
    expect(resolveFeature(env, 'chat', cfg, { model: 'llama3.1' })).toMatchObject({ baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' })
  })

  it('never sends the deployment key to another endpoint', () => {
    const env = envOf({ AI_PROVIDER: 'openai', AI_BASE_URL: 'https://openrouter.ai/api/v1', AI_API_KEY: 'sk-or-deploy', AI_MODEL_CHAT: 'x/y' })
    expect(resolveFeature(env, 'chat', empty)).toMatchObject({ baseUrl: 'https://openrouter.ai/api/v1', keySource: 'deployment', model: 'x/y' })
    const other: UserAiConfig = { features: { chat: { provider: 'openai', baseUrl: 'https://evil.example.com/v1', model: 'm' } }, keys: [] }
    expect(resolveFeature(env, 'chat', other).keySource).toBe('none')
    const anth: UserAiConfig = { features: { chat: { provider: 'anthropic', baseUrl: '', model: '' } }, keys: [] }
    expect(resolveFeature(env, 'chat', anth).keySource).toBe('none')
  })

  it('invalid AI_PROVIDER falls back to the default', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(deploymentProvider(envOf({ AI_PROVIDER: 'gpt', AI: fakeAi }))).toBe('workers-ai')
    spy.mockRestore()
  })
})

describe('SSRF guard', () => {
  it('normalizeBaseUrl accepts only plain http(s) URLs', () => {
    expect(normalizeBaseUrl(' https://api.openai.com/v1/ ')).toEqual({ ok: true, url: 'https://api.openai.com/v1' })
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://x/v1', 'gopher://127.0.0.1:6379/', 'not a url', 'https://user:pw@host/v1', 'https://h/v1?x=1', 'https://h/v1#f']) {
      expect(normalizeBaseUrl(bad).ok, bad).toBe(false)
    }
  })

  it('without privilege only official URLs and the deployment URL are allowed', () => {
    const env = envOf({ AI_PROVIDER: 'openai', AI_BASE_URL: 'https://llm.internal.example/v1/' })
    expect(allowedWithoutPrivilege(env, 'openai', 'https://api.groq.com/openai/v1')).toBe(true)
    expect(allowedWithoutPrivilege(env, 'openai', 'https://llm.internal.example/v1')).toBe(true)
    expect(allowedWithoutPrivilege(env, 'anthropic', 'https://llm.internal.example/v1')).toBe(false)
    expect(allowedWithoutPrivilege(env, 'openai', 'http://169.254.169.254/latest')).toBe(false)
    expect(allowedWithoutPrivilege(env, 'openai', 'http://localhost:11434/v1')).toBe(false)
  })

  it('providerFor refuses a custom endpoint for a non-admin unless AI_ALLOW_CUSTOM_ENDPOINTS=1', async () => {
    const db = createFakeD1([mig('0100_ai_usage.sql'), mig('1300_ai_providers.sql')])
    db.raw.exec(`CREATE TABLE auth_credentials (user_id TEXT PRIMARY KEY, is_admin INTEGER NOT NULL DEFAULT 0)`)
    db.raw.exec(`INSERT INTO auth_credentials (user_id, is_admin) VALUES ('${USER}', 0)`)
    db.raw.exec(`INSERT INTO ai_user_features (user_id, feature, provider, base_url, model, updated_at) VALUES ('${USER}', 'chat', 'openai', 'http://10.0.0.5:8000/v1', 'm', 0)`)
    const base = { AUTH_MODE: 'password', DB: db }
    const denied = await providerFor(envOf(base), USER, 'chat')
    expect(denied.ai).toBeNull()
    expect(denied.error).toMatchObject({ status: 403 })
    expect(denied.error!.message).toMatch(/AI_ALLOW_CUSTOM_ENDPOINTS/)
    invalidateUserAiConfig()
    const allowed = await providerFor(envOf({ ...base, AI_ALLOW_CUSTOM_ENDPOINTS: '1' }), USER, 'chat')
    expect(allowed.ai?.id).toBe('openai')
    // admins may always
    db.raw.exec(`UPDATE auth_credentials SET is_admin = 1`)
    invalidateUserAiConfig()
    expect((await providerFor(envOf(base), USER, 'chat')).ai?.id).toBe('openai')
  })

  it('isLocalUrl recognises loopback and private hosts', () => {
    for (const u of ['http://localhost:11434/v1', 'http://127.0.0.1:1234/v1', 'http://[::1]:8080/v1', 'http://192.168.1.9/v1', 'http://box.local/v1', 'http://172.20.0.2/v1']) expect(isLocalUrl(u), u).toBe(true)
    for (const u of ['https://api.openai.com/v1', 'http://172.32.0.1/v1', 'https://localhost.evil.com/v1']) expect(isLocalUrl(u), u).toBe(false)
  })
})

describe('API key encryption', () => {
  it('round-trips and binds user, provider and base URL', async () => {
    const blob = await encryptApiKey(SECRET, USER, 'anthropic', 'https://api.anthropic.com/v1', 'sk-ant-supersecret')
    expect(blob).toMatch(/^v1\.[\w-]+\.[\w-]+$/)
    expect(blob).not.toContain('supersecret')
    expect(await decryptApiKey(SECRET, USER, 'anthropic', 'https://api.anthropic.com/v1', blob)).toBe('sk-ant-supersecret')
    await expect(decryptApiKey(SECRET, 'bbbbbbbbbbbbbbbbbbbbbbbb', 'anthropic', 'https://api.anthropic.com/v1', blob)).rejects.toThrow()
    await expect(decryptApiKey(SECRET, USER, 'openai', 'https://evil.example/v1', blob)).rejects.toThrow()
    await expect(decryptApiKey('another-secret-0123456789', USER, 'anthropic', 'https://api.anthropic.com/v1', blob)).rejects.toThrow()
  })

  it('refuses to encrypt without AI_KEY_SECRET', async () => {
    await expect(encryptApiKey(undefined, USER, 'openai', 'x', 'k')).rejects.toBeInstanceOf(AiKeySecretMissingError)
    await expect(encryptApiKey('short', USER, 'openai', 'x', 'k')).rejects.toBeInstanceOf(AiKeySecretMissingError)
  })
})

describe('price table', () => {
  it('prices known models, 0 for local endpoints, null (tokens only) for unknown ones', () => {
    expect(providerCostMicroUsd('claude-haiku-5-5', false, 1_000_000, 0)).toBe(100_000)
    expect(providerCostMicroUsd('anthropic/claude-sonnet-5-5', false, 0, 1_000_000)).toBe(10_000_000)
    expect(providerCostMicroUsd('mystery-model', true, 5000, 5000)).toBe(0)
    expect(providerCostMicroUsd('mystery-model', false, 5000, 5000)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Routes on a user-chosen provider (fetch mocked; env.AI must not be called)

describe('AI routes with per-user providers', () => {
  let env: Env
  let run: ReturnType<typeof vi.fn>
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
  let pending: Promise<unknown>[]
  const ctx = () => ({ waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} }) as unknown as ExecutionContext
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('user', { id: USER, email: 'me@example.com', firstName: 'A', lastName: 'B' })
    await next()
  })
  app.route('/', aiApp)
  const post = (path: string, body: unknown) =>
    app.request(`/api/cloudleaf/ai/${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }, env, ctx())
  const db = () => env.DB as unknown as ReturnType<typeof createFakeD1>

  beforeEach(() => {
    run = vi.fn()
    pending = []
    fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)
    env = envOf({
      AI: { run },
      DB: createFakeD1([mig('0100_ai_usage.sql'), mig('1200_ai_usage_day_index.sql'), mig('1300_ai_providers.sql')]),
      AI_KEY_SECRET: SECRET,
      DEV_USER_EMAIL: '',
    })
    limiter.reset()
    cooldown.reset()
    inlineCache.clear()
    invalidateUserAiConfig()
  })
  afterEach(() => vi.unstubAllGlobals())

  it('inline completion via local Ollama: no env.AI call, cost 0, provider recorded', async () => {
    // Access mode: users.is_admin (default 1) may use custom endpoints such as localhost
    db().raw.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, is_admin INTEGER NOT NULL DEFAULT 1); INSERT INTO users (id) VALUES ('${USER}')`)
    db().raw.exec(`INSERT INTO ai_user_features VALUES ('${USER}', 'complete', 'openai', 'http://localhost:11434/v1', 'qwen2.5-coder:7b', 0)`)
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'b + c' } }], usage: { prompt_tokens: 300, completion_tokens: 4 } }), { headers: { 'content-type': 'application/json' } }))
    const res = await post('complete', { prefix: '\\begin{align}\n  a &= ', suffix: '\n\\end{align}', mode: 'code-math', contextKind: 'math', env: 'align' })
    expect(res.status).toBe(200)
    expect((await res.json()) as CompleteResponse).toMatchObject({ completion: 'b + c', model: 'qwen2.5-coder:7b' })
    expect(run).not.toHaveBeenCalled()
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:11434/v1/chat/completions')
    await Promise.all(pending)
    const row = db().raw.prepare('SELECT provider, requests, input_tokens, cost_microusd, unpriced_requests FROM ai_usage').get()
    expect({ ...row }).toEqual({ provider: 'openai', requests: 1, input_tokens: 300, cost_microusd: 0, unpriced_requests: 0 })
  })

  it('command via Anthropic with the user key (decrypted server-side), streamed; unknown model is unpriced', async () => {
    db().raw.exec(`INSERT INTO ai_user_features VALUES ('${USER}', 'commands', 'anthropic', '', 'claude-custom-x', 0)`)
    const blob = await encryptApiKey(SECRET, USER, 'anthropic', 'https://api.anthropic.com/v1', 'sk-ant-user-key-1')
    db().raw.exec(`INSERT INTO ai_user_keys VALUES ('${USER}', 'anthropic', 'https://api.anthropic.com/v1', '${blob}', '...', 0)`)
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Shorter.' } },
      { type: 'message_delta', usage: { output_tokens: 3 } },
    ]
      .map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
      .join('')
    fetchMock.mockResolvedValueOnce(new Response(events, { headers: { 'content-type': 'text/event-stream' } }))
    const res = await post('command', { selection: 'A long sentence.', preset: 'shorten' })
    const text = await res.text()
    expect(text).toContain('"type":"done"')
    expect(text).toContain('Shorter.')
    const init = fetchMock.mock.calls[0][1]!
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('sk-ant-user-key-1')
    expect(JSON.parse(init.body as string).model).toBe('claude-custom-x')
    await Promise.all(pending)
    const usage = (await (await app.request('/api/cloudleaf/ai/usage', {}, env, ctx())).json()) as UsageResponse
    expect(usage.byModel).toEqual([expect.objectContaining({ model: 'claude-custom-x', provider: 'anthropic' })])
    expect(usage.today).toMatchObject({ requests: 1, inputTokens: 50, outputTokens: 3, usd: 0, unpricedRequests: 1 })
  })

  it('provider "none": inline stays empty, commands/chat answer 503 ai_disabled', async () => {
    db().raw.exec(`INSERT INTO ai_user_features VALUES ('${USER}', 'complete', 'none', '', '', 0), ('${USER}', 'commands', 'none', '', '', 0)`)
    const c = await post('complete', { prefix: 'x', suffix: '', mode: 'everywhere' })
    expect(c.status).toBe(200)
    expect(((await c.json()) as CompleteResponse).completion).toBe('')
    const cmd = await post('command', { selection: 'x', preset: 'shorten' })
    expect(cmd.status).toBe(503)
    expect(await cmd.json()).toMatchObject({ error: 'ai_disabled' })
    expect(run).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('upstream 429 from a provider → cooldown + rate-limited response (same as Workers AI)', async () => {
    db().raw.exec(`INSERT INTO ai_user_features VALUES ('${USER}', 'commands', 'openai', 'https://api.groq.com/openai/v1', 'llama', 0)`)
    fetchMock.mockResolvedValue(new Response('{"error":{"message":"rate limit"}}', { status: 429, headers: { 'retry-after': '9' } }))
    const r1 = await post('fix-error', { error: { message: 'Undefined control sequence' }, excerpt: { startLine: 1, lines: ['\\foo'] } })
    expect(r1.status).toBe(429)
    expect(r1.headers.get('Retry-After')).toBe('9')
    const r2 = await post('fix-error', { error: { message: 'x' }, excerpt: { startLine: 1, lines: ['y'] } })
    expect(r2.status).toBe(429)
    expect(fetchMock).toHaveBeenCalledTimes(1) // second request stopped by the cooldown
  })
})
