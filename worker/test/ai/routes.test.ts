import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv, Env } from '../../src/contracts'
import { aiApp, inlineCache } from '../../src/ai/routes'
import { cooldown, limiter, USER_RPM } from '../../src/ai/ratelimit'
import type { CommandEvent, CompleteResponse, FixErrorResponse, UsageResponse } from '../../src/ai/shared'
import { createFakeD1 } from './helpers/fake-d1.js'

const MIGRATION = decodeURIComponent(new URL('../../migrations/0100_ai_usage.sql', import.meta.url).pathname)
const INLINE = '@cf/zai-org/glm-4.7-flash'
const SMART = '@cf/deepseek-ai/deepseek-v4.1-flash-1017'

type RunFn = (model: string, input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<unknown>

function chatOut(content: string, usage = { prompt_tokens: 500, completion_tokens: 12 }) {
  return { id: 'x', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage }
}

function sseStream(events: unknown[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  const body = events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('')
  // split into awkward chunks to exercise the parser's buffering
  const chunks = body.match(/[\s\S]{1,7}/g) ?? []
  return new ReadableStream({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(enc.encode(c))
      ctrl.close()
    },
  })
}

let run: ReturnType<typeof vi.fn<RunFn>>
let env: Env
let pending: Promise<unknown>[]
const ctx = () => ({ waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} }) as unknown as ExecutionContext

// wrap aiApp with a fake auth middleware, like worker/src/index.ts does
const app = new Hono<AppEnv>()
app.use('*', async (c, next) => {
  c.set('user', { id: c.req.header('x-test-user') ?? 'aaaaaaaaaaaaaaaaaaaaaaaa', email: 'me@example.com', firstName: 'A', lastName: 'B' })
  await next()
})
app.route('/', aiApp)

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await app.request(`/api/cloudleaf/ai/${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } }, env, ctx())
  return res
}
async function flush() {
  await Promise.all(pending)
  pending = []
}

beforeEach(() => {
  run = vi.fn<RunFn>()
  pending = []
  env = {
    AI: { run } as unknown as Ai,
    DB: createFakeD1([MIGRATION]),
    AI_GATEWAY_ID: 'cloudleaf',
    AI_MODEL_INLINE: INLINE,
    AI_MODEL_SMART: SMART,
    DEV_USER_EMAIL: '',
  } as unknown as Env
  limiter.reset()
  cooldown.reset()
  inlineCache.clear()
})
afterEach(() => vi.useRealTimers())

const completeBody = { prefix: '\\begin{align}\n  a &= ', suffix: '\n\\end{align}', mode: 'code-math', contextKind: 'math', env: 'align' }

describe('POST /complete', () => {
  it('calls the inline model through the gateway with small max_tokens, cleans output, records usage', async () => {
    run.mockResolvedValueOnce(chatOut('```latex\nb + c\n```'))
    const res = await post('complete', completeBody)
    expect(res.status).toBe(200)
    const json = (await res.json()) as CompleteResponse
    expect(json).toMatchObject({ completion: 'b + c', cached: false, model: INLINE, usage: { inputTokens: 500, outputTokens: 12 } })
    const [model, input, opts] = run.mock.calls[0]
    expect(model).toBe(INLINE)
    expect(input).toMatchObject({ max_tokens: 64, temperature: 0, chat_template_kwargs: { enable_thinking: false } })
    expect(opts).toMatchObject({ gateway: { id: 'cloudleaf', cacheTtl: 3600 } })
    await flush()
    const usage = (await (await app.request('/api/cloudleaf/ai/usage', {}, env, ctx())).json()) as UsageResponse
    expect(usage.today).toMatchObject({ requests: 1, inputTokens: 500, outputTokens: 12 })
    // 500 * 0.0605 + 12 * 0.40 per 1M = 0.0000350 USD
    expect(usage.today.usd).toBeCloseTo(0.000035, 6)
    expect(usage.byModel[0].model).toBe(INLINE)
  })

  it('serves identical requests from the Worker cache without calling the model', async () => {
    run.mockResolvedValue(chatOut('b'))
    await post('complete', completeBody)
    const res = await post('complete', completeBody)
    expect(((await res.json()) as CompleteResponse).cached).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
    await flush()
    const usage = (await (await app.request('/api/cloudleaf/ai/usage', {}, env, ctx())).json()) as UsageResponse
    expect(usage.today).toMatchObject({ requests: 1, cacheHits: 1 })
  })

  it('mode off → no call unless manual', async () => {
    const res = await post('complete', { ...completeBody, mode: 'off' })
    expect(((await res.json()) as CompleteResponse).completion).toBe('')
    expect(run).not.toHaveBeenCalled()
    run.mockResolvedValueOnce(chatOut('x'))
    await post('complete', { ...completeBody, mode: 'off', manual: true })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('estimates usage when the model omits it', async () => {
    run.mockResolvedValueOnce({ response: 'b + c' })
    const json = (await (await post('complete', completeBody)).json()) as CompleteResponse
    expect(json.completion).toBe('b + c')
    expect(json.usage.inputTokens).toBeGreaterThan(50)
    expect(json.usage.outputTokens).toBe(2)
  })

  it('upstream 429 → 429 with Retry-After, then cooldown short-circuits without calling the model', async () => {
    run.mockRejectedValueOnce(new Error('3040: Capacity temporarily exceeded, please try again.'))
    const res = await post('complete', completeBody)
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('2')
    expect(await res.json()).toMatchObject({ error: 'rate_limited', scope: 'upstream', retryAfter: 2 })
    const res2 = await post('complete', { ...completeBody, prefix: 'different' })
    expect(res2.status).toBe(429)
    expect(run).toHaveBeenCalledTimes(1)
    await flush()
    const usage = (await (await app.request('/api/cloudleaf/ai/usage', {}, env, ctx())).json()) as UsageResponse
    expect(usage.today.rateLimited).toBe(2)
    expect(usage.today.requests).toBe(0)
  })

  it('exponential backoff on repeated 429s and honours explicit retry-after', () => {
    const now = 1_000_000
    expect(cooldown.note429(INLINE, undefined, now)).toBe(2)
    expect(cooldown.note429(INLINE, undefined, now)).toBe(4)
    expect(cooldown.note429(INLINE, undefined, now)).toBe(8)
    expect(cooldown.check(INLINE, now + 7000).ok).toBe(false)
    expect(cooldown.check(INLINE, now + 8000).ok).toBe(true)
    expect(cooldown.note429(SMART, 30, now)).toBe(30)
    cooldown.noteSuccess(INLINE)
    expect(cooldown.check(INLINE, now).ok).toBe(true)
  })

  it('per-user rate limit (other users unaffected)', async () => {
    run.mockImplementation(async () => chatOut('x'))
    for (let i = 0; i < USER_RPM.inline; i++) {
      const r = await post('complete', { ...completeBody, prefix: `p${i}` })
      expect(r.status).toBe(200)
    }
    const limited = await post('complete', { ...completeBody, prefix: 'one more' })
    expect(limited.status).toBe(429)
    expect(await limited.json()).toMatchObject({ scope: 'user' })
    const other = await post('complete', { ...completeBody, prefix: 'other user' }, { 'x-test-user': 'bbbbbbbbbbbbbbbbbbbbbbbb' })
    expect(other.status).toBe(200)
  })

  it('rejects oversized bodies', async () => {
    const res = await post('complete', { ...completeBody, prefix: 'x'.repeat(300_000) })
    expect(res.status).toBe(413)
    expect(run).not.toHaveBeenCalled()
  })

  it('client abort maps to 499 without accounting a request', async () => {
    run.mockRejectedValueOnce(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
    const res = await post('complete', completeBody)
    expect(res.status).toBe(499)
  })
})

async function readSse(res: Response): Promise<CommandEvent[]> {
  const text = await res.text()
  return text
    .split('\n\n')
    .filter(b => b.startsWith('data: '))
    .map(b => JSON.parse(b.slice(6)) as CommandEvent)
}

describe('POST /command (SSE)', () => {
  it('streams deltas from the smart model with reasoning_effort none, then a cleaned done event', async () => {
    run.mockResolvedValueOnce(
      sseStream([
        { choices: [{ index: 0, delta: { content: '```latex\n\\begin{align*}\n' } }] },
        { choices: [{ index: 0, delta: { content: 'a &= b\n\\end{align*}\n```' } }] },
        { choices: [], usage: { prompt_tokens: 800, completion_tokens: 20 } },
        '[DONE]',
      ]),
    )
    const res = await post('command', { preset: 'align', selection: '$$a = b$$', before: '', after: '' })
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const events = await readSse(res)
    expect(events.filter(e => e.type === 'delta')).toHaveLength(2)
    const done = events.at(-1)!
    expect(done).toMatchObject({ type: 'done', text: '\\begin{align*}\na &= b\n\\end{align*}', usage: { inputTokens: 800, outputTokens: 20 }, model: SMART })
    const [model, input] = run.mock.calls[0]
    expect(model).toBe(SMART)
    expect(input).toMatchObject({ stream: true, reasoning_effort: 'none' })
    await flush()
    const usage = (await (await app.request('/api/cloudleaf/ai/usage', {}, env, ctx())).json()) as UsageResponse
    expect(usage.thisMonth).toMatchObject({ requests: 1, inputTokens: 800, outputTokens: 20 })
  })

  it('accepts legacy {response} chunks', async () => {
    run.mockResolvedValueOnce(sseStream([{ response: 'x' }, { response: 'y' }, '[DONE]']))
    const events = await readSse(await post('command', { preset: 'fix', selection: 'q', before: '', after: '' }))
    expect(events.at(-1)).toMatchObject({ type: 'done', text: 'xy' })
  })

  it('requires an instruction for free-form commands', async () => {
    expect((await post('command', { preset: 'free', selection: '', before: '', after: '' })).status).toBe(400)
  })

  it('429 before streaming → JSON 429', async () => {
    run.mockRejectedValueOnce(new Error('AiError: 429 Too Many Requests'))
    const res = await post('command', { preset: 'fix', selection: 'q', before: '', after: '' })
    expect(res.status).toBe(429)
  })

  it('error mid-stream → error event', async () => {
    const enc = new TextEncoder()
    run.mockResolvedValueOnce(
      new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'))
          ctrl.error(new Error('3040: Capacity temporarily exceeded'))
        },
      }),
    )
    const events = await readSse(await post('command', { preset: 'fix', selection: 'q', before: '', after: '' }))
    expect(events.at(-1)).toMatchObject({ type: 'error', status: 429 })
  })
})

describe('POST /fix-error', () => {
  const excerpt = { startLine: 10, lines: ['\\begin{itemize}', '\\item one', '\\item \\textbf{two', '\\end{itemize}'] }
  it('returns a minimal line patch with reasoning_effort low', async () => {
    run.mockResolvedValueOnce(
      chatOut('EXPLANATION: Missing closing brace.\n```latex\n\\begin{itemize}\n\\item one\n\\item \\textbf{two}\n\\end{itemize}\n```'),
    )
    const res = await post('fix-error', { error: { message: 'Runaway argument?', line: 12 }, excerpt })
    const json = (await res.json()) as FixErrorResponse
    expect(json.explanation).toBe('Missing closing brace.')
    expect(json.patch).toEqual({ fromLine: 12, toLine: 12, newLines: ['\\item \\textbf{two}'] })
    expect(run.mock.calls[0][1]).toMatchObject({ reasoning_effort: 'low' })
    expect(run.mock.calls[0][2]).toMatchObject({ gateway: { id: 'cloudleaf', cacheTtl: 3600 } })
  })
  it('retry bypasses the gateway cache', async () => {
    run.mockResolvedValueOnce(chatOut('EXPLANATION: none\n```latex\nx\n```'))
    await post('fix-error', { error: { message: 'e' }, excerpt: { startLine: 1, lines: ['x'] }, retry: true })
    expect(run.mock.calls[0][2]).toMatchObject({ gateway: { id: 'cloudleaf', skipCache: true } })
  })
  it('refuses to build a patch from a fragment', async () => {
    run.mockResolvedValueOnce(chatOut('EXPLANATION: brace\n```latex\n\\item \\textbf{two}\n```'))
    const long = { startLine: 1, lines: Array.from({ length: 20 }, (_, i) => `line ${i}`) }
    const json = (await (await post('fix-error', { error: { message: 'e' }, excerpt: long })).json()) as FixErrorResponse
    expect(json.patch).toBeNull()
    expect(json.corrected).toEqual(['\\item \\textbf{two}'])
  })
  it('keeps blank lines at the excerpt edges that the model dropped', async () => {
    run.mockResolvedValueOnce(chatOut('EXPLANATION: typo\n```latex\n\\begin{itemize}\n\\item one\n```'))
    const ex = { startLine: 7, lines: ['', '\\beginn{itemize}', '\\item one', '', ''] }
    const json = (await (await post('fix-error', { error: { message: 'e' }, excerpt: ex })).json()) as FixErrorResponse
    expect(json.patch).toEqual({ fromLine: 8, toLine: 8, newLines: ['\\begin{itemize}'] })
  })
  it('drops blank-line-only patches (model says the fix is elsewhere)', async () => {
    run.mockResolvedValueOnce(chatOut('EXPLANATION: The typo is outside this excerpt.\n```latex\na\nb\nc\n```'))
    const ex = { startLine: 5, lines: ['a', '', 'b', 'c'] }
    const json = (await (await post('fix-error', { error: { message: 'e' }, excerpt: ex })).json()) as FixErrorResponse
    expect(json.patch).toBeNull()
    expect(json.explanation).toBe('The typo is outside this excerpt.')
  })
  it('validates input', async () => {
    expect((await post('fix-error', { excerpt })).status).toBe(400)
  })
})

describe('GET /usage', () => {
  it('aggregates by day and month across kinds/models', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-03T23:59:00Z'))
    run.mockResolvedValue(chatOut('b', { prompt_tokens: 1000, completion_tokens: 100 }))
    await post('complete', completeBody)
    await flush()
    vi.setSystemTime(new Date('2026-12-04T10:00:00Z'))
    await post('complete', { ...completeBody, prefix: 'z' })
    run.mockResolvedValueOnce(chatOut('EXPLANATION: e\n```latex\nx\n```', { prompt_tokens: 2000, completion_tokens: 200 }))
    await post('fix-error', { error: { message: 'e' }, excerpt: { startLine: 1, lines: ['x'] } })
    await flush()
    const usage = (await (await app.request('/api/cloudleaf/ai/usage', {}, env, ctx())).json()) as UsageResponse
    expect(usage.day).toBe('2026-12-04')
    expect(usage.today.requests).toBe(2)
    expect(usage.thisMonth.requests).toBe(3)
    expect(usage.thisMonth.inputTokens).toBe(4000)
    // inline: 2 × (1000×0.0605 + 100×0.40)/1M; fix: (2000×0.30 + 200×1.20)/1M
    expect(usage.thisMonth.usd).toBeCloseTo(2 * 0.0001005 + 0.00084, 5) // integer micro-USD per row
    expect(usage.byModel).toHaveLength(2)
  })
})
