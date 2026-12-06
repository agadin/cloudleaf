import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv, Env } from '../../src/contracts'
import { aiApp, inlineCache } from '../../src/ai/routes'
import { cooldown, limiter } from '../../src/ai/ratelimit'
import { DAILY_BUDGET_DEFAULTS, dailyBudget, secondsUntilUtcMidnight } from '../../src/ai/helpers'
import { utcDay } from '../../src/ai/usage'
import { createFakeD1 } from './helpers/fake-d1.js'

const mig = (f: string) => decodeURIComponent(new URL(`../../migrations/${f}`, import.meta.url).pathname)
const INLINE = '@cf/zai-org/glm-4.7-flash'
const SMART = '@cf/deepseek-ai/deepseek-v4.1-flash-1017'
const USER = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const OTHER = 'bbbbbbbbbbbbbbbbbbbbbbbb'

type RunFn = (model: string, input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<unknown>
const chatOut = (content: string) => ({
  id: 'x',
  object: 'chat.completion',
  model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 500, completion_tokens: 12 },
})

let run: ReturnType<typeof vi.fn<RunFn>>
let env: Env
let db: ReturnType<typeof createFakeD1>
const ctx = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} }) as unknown as ExecutionContext

const app = new Hono<AppEnv>()
app.use('*', async (c, next) => {
  c.set('user', { id: c.req.header('x-test-user') ?? USER, email: 'me@example.com', firstName: 'A', lastName: 'B' })
  await next()
})
app.route('/', aiApp)

let n = 0
function complete(user = USER) {
  // unique prefix per call so the inline cache never short-circuits the limit check
  const body = { prefix: `x_${n++} = `, suffix: '', mode: 'code-math', contextKind: 'math', env: 'align' }
  return app.request(
    '/api/cloudleaf/ai/complete',
    { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-test-user': user } },
    env,
    ctx(),
  )
}

function seed(user: string, day: string, costMicroUsd: number, requests = 1, model = SMART, kind = 'command') {
  db.raw
    .prepare('INSERT INTO ai_usage (user_id, day, model, kind, requests, cost_microusd) VALUES (?, ?, ?, ?, ?, ?)')
    .all(user, day, model, kind, requests, costMicroUsd)
}

const today = () => utcDay(new Date())
const yesterday = () => utcDay(new Date(Date.now() - 86_400_000))

beforeEach(() => {
  run = vi.fn<RunFn>().mockResolvedValue(chatOut('b'))
  db = createFakeD1([mig('0100_ai_usage.sql'), mig('1200_ai_usage_day_index.sql')])
  env = {
    AI: { run } as unknown as Ai,
    DB: db,
    AI_GATEWAY_ID: 'cloudleaf',
    AI_MODEL_INLINE: INLINE,
    AI_MODEL_SMART: SMART,
    DEV_USER_EMAIL: '',
    AI_DAILY_USER_MICROUSD: '1000',
    AI_DAILY_GLOBAL_MICROUSD: '5000',
  } as unknown as Env
  limiter.reset()
  cooldown.reset()
  inlineCache.clear()
})
afterEach(() => vi.useRealTimers())

describe('durable daily AI budget', () => {
  it('passes when today is below the per-user cap', async () => {
    seed(USER, today(), 999)
    const res = await complete()
    expect(res.status).toBe(200)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('rejects with 429 once today reaches the per-user cap, without calling the model', async () => {
    seed(USER, today(), 1000)
    const res = await complete()
    expect(res.status).toBe(429)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({ error: 'rate_limited', scope: 'user', cap: 'daily_user' })
    expect(String(body.message)).toMatch(/Daily AI budget/)
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect(run).not.toHaveBeenCalled()
  })

  it("does not count yesterday's usage", async () => {
    seed(USER, yesterday(), 1_000_000, 100_000)
    const res = await complete()
    expect(res.status).toBe(200)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('per-user cap does not block other users, but the global cap blocks everyone', async () => {
    seed(USER, today(), 1000)
    expect((await complete(OTHER)).status).toBe(200)

    seed(OTHER, today(), 900) // OTHER below its own cap
    seed('cccccccccccccccccccccccc', today(), 900, 1, INLINE, 'inline')
    seed('dddddddddddddddddddddddd', today(), 900)
    seed('eeeeeeeeeeeeeeeeeeeeeeee', today(), 900) // global ≈ 1000 + 4*900 + 35 (first call) = 4635 < 5000
    expect((await complete(OTHER)).status).toBe(200)
    seed('ffffffffffffffffffffffff', today(), 900) // global > 5000
    const res = await complete(OTHER)
    expect(res.status).toBe(429)
    expect(await res.json()).toMatchObject({ error: 'rate_limited', cap: 'daily_global' })
  })

  it('enforces the request-count cap too', async () => {
    env = { ...env, AI_DAILY_USER_REQUESTS: '3' } as unknown as Env
    seed(USER, today(), 0, 3)
    expect((await complete()).status).toBe(429)
  })

  it('counts real usage recorded by previous calls (shared D1 state, not per-isolate memory)', async () => {
    env = { ...env, AI_DAILY_USER_MICROUSD: '1' } as unknown as Env
    expect((await complete()).status).toBe(200) // records ~35 µUSD via account()
    await new Promise(r => setTimeout(r, 0))
    limiter.reset() // simulate a fresh isolate: in-memory state gone, D1 still remembers
    expect((await complete()).status).toBe(429)
  })

  it('fails closed with 503 when the usage table cannot be read', async () => {
    env = { ...env, DB: createFakeD1([]) } as unknown as Env
    const res = await complete()
    expect(res.status).toBe(503)
    expect(run).not.toHaveBeenCalled()
  })
})

describe('budget config', () => {
  it('uses defaults for unset, zero, negative or garbage values', () => {
    expect(dailyBudget({} as Env)).toEqual(DAILY_BUDGET_DEFAULTS)
    expect(
      dailyBudget({ AI_DAILY_USER_MICROUSD: '0', AI_DAILY_GLOBAL_MICROUSD: '-5', AI_DAILY_USER_REQUESTS: 'abc', AI_DAILY_GLOBAL_REQUESTS: '' } as unknown as Env),
    ).toEqual(DAILY_BUDGET_DEFAULTS)
    expect(dailyBudget({ AI_DAILY_USER_MICROUSD: '250000' } as unknown as Env).userMicroUsd).toBe(250_000)
  })

  it('Retry-After points at the next UTC midnight', () => {
    expect(secondsUntilUtcMidnight(new Date('2026-12-06T23:59:30Z'))).toBe(30)
    expect(secondsUntilUtcMidnight(new Date('2026-12-06T00:00:00Z'))).toBe(86_400)
  })
})
