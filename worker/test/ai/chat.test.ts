import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv, Env } from '../../src/contracts'
import { aiApp } from '../../src/ai/routes'
import { cooldown, limiter } from '../../src/ai/ratelimit'
import { setChatProjectSource } from '../../src/ai/project-source'
import { parseSse } from '../../src/ai/ai-client'
import type { ChatDetailResponse, ChatEvent, ChatListResponse, UsageResponse } from '../../src/ai/shared'
import { createFakeD1 } from './helpers/fake-d1.js'

const mig = (f: string) => decodeURIComponent(new URL(`../../migrations/${f}`, import.meta.url).pathname)
const SMART = '@cf/deepseek-ai/deepseek-v4.1-flash-1017'
const PID = 'aaaaaaaaaaaaaaaaaaaaaaa1'
const OTHER = 'bbbbbbbbbbbbbbbbbbbbbbb2'
const USER = 'cccccccccccccccccccccccc'

type RunFn = (model: string, input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<unknown>

/** Workers AI-style stream: per-chunk usage, reasoning deltas, then the aggregate usage line. */
function realStream(parts: string[], opts: { reasoning?: string[]; usage?: { prompt_tokens: number; completion_tokens: number } } = {}) {
  const enc = new TextEncoder()
  const ev: unknown[] = [{ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }], usage: { prompt_tokens: 900, completion_tokens: 0 } }]
  for (const r of opts.reasoning ?? []) ev.push({ choices: [{ index: 0, delta: { reasoning_content: r } }], usage: { prompt_tokens: 0, completion_tokens: 1 } })
  for (const p of parts) ev.push({ choices: [{ index: 0, delta: { content: p } }], usage: { prompt_tokens: 0, completion_tokens: 2 } })
  ev.push({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0 } })
  if (opts.usage) ev.push({ response: '', usage: opts.usage })
  const body = ev.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'
  const chunks = body.match(/[\s\S]{1,11}/g) ?? []
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch))
      c.close()
    },
  })
}

let run: ReturnType<typeof vi.fn<RunFn>>
let env: Env
let pending: Promise<unknown>[]
const docs = [
  { path: 'main.tex', lines: ['\\documentclass{article}', '\\begin{document}', '\\section{Intro}', '\\input{chapters/one}', '\\end{document}'] },
  { path: 'chapters/one.tex', lines: ['\\section{One}', 'Text of chapter one.', '\\subsection{Detail}'] },
  { path: 'refs.bib', lines: ['@article{a,', 'title={A}}', '@book{b, title={B}}'] },
]
const listDocs = vi.fn(async () => docs)
const ctx = () => ({ waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} }) as unknown as ExecutionContext

const app = new Hono<AppEnv>()
app.use('*', async (c, next) => {
  c.set('user', { id: USER, email: 'me@example.com', firstName: 'A', lastName: 'B' })
  await next()
})
app.route('/', aiApp)

const req = async (method: string, path: string, body?: unknown): Promise<Response> =>
  app.request(
    `/api/cloudleaf/ai/${path}`,
    { method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) },
    env,
    ctx(),
  )

async function events(res: Response): Promise<ChatEvent[]> {
  const text = await res.text()
  return text
    .split('\n\n')
    .filter(b => b.startsWith('data:'))
    .map(b => JSON.parse(b.slice(5)))
}
async function flush() {
  while (pending.length) await Promise.all(pending.splice(0))
}

beforeEach(() => {
  run = vi.fn<RunFn>()
  pending = []
  listDocs.mockClear()
  env = {
    AI: { run } as unknown as Ai,
    DB: createFakeD1([mig('0100_ai_usage.sql'), mig('0700_ai_chat.sql')]),
    AI_GATEWAY_ID: '',
    AI_MODEL_SMART: SMART,
    DEV_USER_EMAIL: '',
  } as unknown as Env
  limiter.reset()
  cooldown.reset()
  setChatProjectSource({ canAccess: async (_e, _u, p) => p === PID, listDocs })
})
afterEach(() => setChatProjectSource())

describe('POST /chat', () => {
  it('streams an answer with reasoning "low", persists both turns and records real usage', async () => {
    run.mockResolvedValueOnce(realStream(['Use ', '`\\\\begin{align}`', '.'], { reasoning: ['hmm', 'ok'], usage: { prompt_tokens: 900, completion_tokens: 40 } }))
    const res = await req('POST', 'chat', {
      projectId: PID,
      message: 'How do I align equations?',
      context: { file: { path: 'main.tex', text: 'a\n<<CURSOR>>b', startLine: 3, totalLines: 10 } },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const evs = await events(res)
    expect(evs[0]).toMatchObject({ type: 'start', title: 'How do I align equations?', contextUsed: ['file:main.tex'] })
    expect(evs.some(e => e.type === 'thinking')).toBe(true)
    // reasoning never leaks into the answer
    const deltas = evs.filter(e => e.type === 'delta').map(e => (e as { text: string }).text)
    expect(deltas.join('')).toBe('Use `\\\\begin{align}`.')
    const done = evs.at(-1) as Extract<ChatEvent, { type: 'done' }>
    expect(done).toMatchObject({ type: 'done', text: 'Use `\\\\begin{align}`.', usage: { inputTokens: 900, outputTokens: 40 }, model: SMART })

    const [model, input, opts] = run.mock.calls[0]
    expect(model).toBe(SMART)
    expect(input).toMatchObject({ reasoning_effort: 'low', max_completion_tokens: 4096, stream: true })
    expect(opts?.gateway).toBeUndefined() // AI_GATEWAY_ID empty → Workers AI directly
    const msgs = input.messages as Array<{ role: string; content: string }>
    expect(msgs[0].role).toBe('system')
    expect(msgs.at(-1)!.content).toContain('<current_file path="main.tex" lines="3-4 of 10">')
    expect(msgs.at(-1)!.content).toContain('4| <<CURSOR>>b')

    await flush()
    const start = evs[0] as Extract<ChatEvent, { type: 'start' }>
    const detail = (await (await req('GET', `chats/${start.chatId}`)).json()) as ChatDetailResponse
    expect(detail.messages.map(m => [m.role, m.content])).toEqual([
      ['user', 'How do I align equations?'],
      ['assistant', 'Use `\\\\begin{align}`.'],
    ])
    expect(detail.messages[0].context).toEqual(['file:main.tex'])
    const usage = (await (await req('GET', 'usage')).json()) as UsageResponse
    expect(usage.today).toMatchObject({ requests: 1, inputTokens: 900, outputTokens: 40 })
  })

  it('sends earlier turns as history on follow-ups and keeps them in the same chat', async () => {
    run.mockResolvedValueOnce(realStream(['First answer'], { usage: { prompt_tokens: 100, completion_tokens: 3 } }))
    const first = await events(await req('POST', 'chat', { projectId: PID, message: 'Question one' }))
    const chatId = (first[0] as Extract<ChatEvent, { type: 'start' }>).chatId
    await flush()
    run.mockResolvedValueOnce(realStream(['Second'], { usage: { prompt_tokens: 120, completion_tokens: 1 } }))
    const second = await events(await req('POST', 'chat', { projectId: PID, chatId, message: 'And two?' }))
    expect(second[0]).toMatchObject({ type: 'start', chatId })
    const msgs = run.mock.calls[1][1].messages as Array<{ role: string; content: string }>
    expect(msgs.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(msgs[1].content).toBe('Question one')
    expect(msgs[2].content).toBe('First answer')
    expect(msgs[3].content).toBe('And two?')
    await flush()
    const list = (await (await req('GET', `chats?projectId=${PID}`)).json()) as ChatListResponse
    expect(list.chats).toHaveLength(1)
    const detail = (await (await req('GET', `chats/${chatId}`)).json()) as ChatDetailResponse
    expect(detail.messages).toHaveLength(4)
  })

  it('resolves outline and @file references server-side from the live docs', async () => {
    run.mockResolvedValueOnce(realStream(['ok'], { usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    const evs = await events(await req('POST', 'chat', { projectId: PID, message: 'Check @one.tex and @nope.tex please', context: { outline: true } }))
    expect(listDocs).toHaveBeenCalledTimes(1)
    expect((evs[0] as Extract<ChatEvent, { type: 'start' }>).contextUsed).toEqual(['outline', '@chapters/one.tex'])
    const user = (run.mock.calls[0][1].messages as Array<{ content: string }>).at(-1)!.content
    expect(user).toContain('<project_outline>')
    expect(user).toContain('main.tex (main document)')
    expect(user).toContain('    3: \\section{Intro}')
    expect(user).toContain('refs.bib (bibliography, 2 entries)')
    expect(user).toContain('<file path="chapters/one.tex">\n\\section{One}\nText of chapter one.')
    expect(user).toContain('Referenced but not found in the project: @nope.tex')
  })

  it('rejects unknown projects, foreign chats and empty messages without calling the model', async () => {
    expect((await req('POST', 'chat', { projectId: OTHER, message: 'hi' })).status).toBe(404)
    expect((await req('POST', 'chat', { projectId: PID, message: '   ' })).status).toBe(400)
    expect((await req('POST', 'chat', { projectId: 'nope', message: 'hi' })).status).toBe(400)
    expect((await req('POST', 'chat', { projectId: PID, chatId: 'dddddddddddddddddddddddd', message: 'hi' })).status).toBe(404)
    expect((await req('GET', `chats?projectId=${OTHER}`)).status).toBe(404)
    expect(run).not.toHaveBeenCalled()
  })

  it('upstream 429 before streaming → 429 JSON with Retry-After and nothing persisted', async () => {
    run.mockRejectedValueOnce(new Error('3040: Capacity temporarily exceeded, please try again.'))
    const res = await req('POST', 'chat', { projectId: PID, message: 'hi' })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('2')
    await flush()
    const list = (await (await req('GET', `chats?projectId=${PID}`)).json()) as ChatListResponse
    expect(list.chats).toHaveLength(0)
  })

  it('respects the shared 20 rpm smart-model budget (19 calls/min across chat/command/fix)', async () => {
    run.mockImplementation(async () => realStream(['x'], { usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    for (let i = 0; i < 7; i++) {
      await (await req('POST', 'command', { preset: 'fix', selection: 'a', before: '', after: '' })).text()
    }
    const statuses: number[] = []
    for (let i = 0; i < 14; i++) {
      const r = await req('POST', 'chat', { projectId: PID, message: `q${i}` })
      statuses.push(r.status)
      await r.text()
    }
    expect(statuses.filter(s => s === 200)).toHaveLength(12) // per-user chat limit (12/min) hits first
    const r = await req('POST', 'command', { preset: 'fix', selection: 'a', before: '', after: '' })
    expect(r.status).toBe(429) // 7 + 12 = 19 → account-wide window full
    expect(run).toHaveBeenCalledTimes(19)
  })

  it('mid-stream failure → error event, partial answer stored as interrupted', async () => {
    const enc = new TextEncoder()
    run.mockResolvedValueOnce(
      new ReadableStream<Uint8Array>({
        pulls: 0,
        pull(c: ReadableStreamDefaultController<Uint8Array>) {
          if (this.pulls++ === 0) c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial' } }] })}\n\n`))
          else c.error(new Error('upstream connection reset'))
        },
      } as UnderlyingSource<Uint8Array> & { pulls: number }),
    )
    const evs = await events(await req('POST', 'chat', { projectId: PID, message: 'hi' }))
    expect(evs.map(e => e.type)).toEqual(['start', 'delta', 'error'])
    await flush()
    const chatId = (evs[0] as Extract<ChatEvent, { type: 'start' }>).chatId
    const detail = (await (await req('GET', `chats/${chatId}`)).json()) as ChatDetailResponse
    expect(detail.messages.at(-1)!.content).toBe('Partial\n\n*(interrupted)*')
  })
})

describe('chat history routes', () => {
  async function makeChat(msg: string) {
    run.mockResolvedValueOnce(realStream(['a'], { usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    const evs = await events(await req('POST', 'chat', { projectId: PID, message: msg }))
    await flush()
    return (evs[0] as Extract<ChatEvent, { type: 'start' }>).chatId
  }

  it('lists newest first, deletes one, clears all', async () => {
    const a = await makeChat('first chat')
    await new Promise(r => setTimeout(r, 5))
    const b = await makeChat('second chat')
    let list = (await (await req('GET', `chats?projectId=${PID}`)).json()) as ChatListResponse
    expect(list.chats.map(c => c.id)).toEqual([b, a])
    expect((await req('DELETE', `chats/${a}`)).status).toBe(204)
    expect((await req('GET', `chats/${a}`)).status).toBe(404)
    list = (await (await req('GET', `chats?projectId=${PID}`)).json()) as ChatListResponse
    expect(list.chats.map(c => c.title)).toEqual(['second chat'])
    expect(await (await req('DELETE', `chats?projectId=${PID}`)).json()).toEqual({ deleted: 1 })
    list = (await (await req('GET', `chats?projectId=${PID}`)).json()) as ChatListResponse
    expect(list.chats).toEqual([])
    const left = (env.DB as unknown as { raw: { prepare(s: string): { all(): unknown[] } } }).raw.prepare('SELECT COUNT(*) AS n FROM ai_chat_messages').all()
    expect(left).toEqual([{ n: 0 }])
  })
})

describe('parseSse usage aggregation', () => {
  it('uses the aggregate usage line, not the last per-chunk report', async () => {
    const out: Array<{ text?: string; usage?: unknown }> = []
    for await (const ch of parseSse(realStream(['a', 'b'], { usage: { prompt_tokens: 900, completion_tokens: 37 } }))) out.push(ch)
    expect(out.at(-1)).toEqual({ usage: { inputTokens: 900, outputTokens: 37, cachedInputTokens: 0 } })
  })
  it('sums per-chunk completion tokens when no aggregate is sent', async () => {
    const out: Array<{ usage?: { inputTokens: number; outputTokens: number } }> = []
    for await (const ch of parseSse(realStream(['a', 'b', 'c'], { reasoning: ['r'] }))) out.push(ch)
    expect(out.at(-1)!.usage).toMatchObject({ inputTokens: 900, outputTokens: 7 })
  })
})
