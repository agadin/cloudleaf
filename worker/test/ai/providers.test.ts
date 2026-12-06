// OpenAI-compatible and Anthropic providers with a mocked fetch: request shape, streaming, usage, errors.
import { describe, expect, it, vi } from 'vitest'
import { anthropicBody, anthropicProvider, openAiProvider, sseData } from '../../src/ai/providers'
import { AiCallError, type StreamChunk } from '../../src/ai/ai-client'
import type { ChatMessage } from '../../src/ai/prompts'

const msgs: ChatMessage[] = [
  { role: 'system', content: 'You are a LaTeX assistant.' },
  { role: 'user', content: 'Complete: a &= ' },
]

/** SSE body split into awkward 5-byte chunks (exercises buffering). */
function sseBody(lines: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  const chunks = lines.match(/[\s\S]{1,5}/g) ?? []
  return new ReadableStream({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(enc.encode(c))
      ctrl.close()
    },
  })
}
const sse = (events: unknown[]) => events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('')

function mockFetch(...responses: Response[]) {
  const f = vi.fn<typeof fetch>()
  for (const r of responses) f.mockResolvedValueOnce(r)
  return f
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

async function collect(gen: AsyncGenerator<StreamChunk>) {
  const out: StreamChunk[] = []
  for await (const c of gen) out.push(c)
  return out
}

describe('openai-compatible provider', () => {
  it('POSTs /chat/completions with bearer key, model, max_tokens and temperature; normalises usage', async () => {
    const f = mockFetch(json({ choices: [{ message: { role: 'assistant', content: 'b + c' } }], usage: { prompt_tokens: 40, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } } }))
    const p = openAiProvider({ baseUrl: 'https://openrouter.ai/api/v1/', model: 'meta/llama', apiKey: 'sk-test-123456', fetch: f })
    const out = await p.complete(msgs, { maxTokens: 64, temperature: 0, stop: ['\n\n'] })
    expect(out).toEqual({ text: 'b + c', usage: { inputTokens: 40, outputTokens: 3, cachedInputTokens: 8 } })
    const [url, init] = f.mock.calls[0]
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect((init!.headers as Record<string, string>).authorization).toBe('Bearer sk-test-123456')
    expect(JSON.parse(init!.body as string)).toEqual({ model: 'meta/llama', messages: msgs, max_tokens: 64, temperature: 0, stop: ['\n\n'] })
  })

  it('sends no Authorization header without a key (Ollama / LM Studio)', async () => {
    const f = mockFetch(json({ choices: [{ message: { content: 'ok' } }] }))
    const p = openAiProvider({ baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5-coder:7b', fetch: f })
    const out = await p.complete(msgs, { maxTokens: 8 })
    expect(out.text).toBe('ok')
    expect(out.usage).toBeNull()
    expect((f.mock.calls[0][1]!.headers as Record<string, string>).authorization).toBeUndefined()
  })

  it('uses max_completion_tokens on api.openai.com and retries without temperature when rejected', async () => {
    const f = mockFetch(
      json({ error: { message: "Unsupported value: 'temperature' does not support 0 with this model." } }, 400),
      json({ choices: [{ message: { content: 'x' } }] }),
    )
    const p = openAiProvider({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini', apiKey: 'sk-abcdefgh', fetch: f })
    await p.complete(msgs, { maxTokens: 32, temperature: 0 })
    const first = JSON.parse(f.mock.calls[0][1]!.body as string)
    const second = JSON.parse(f.mock.calls[1][1]!.body as string)
    expect(first).toMatchObject({ max_completion_tokens: 32, temperature: 0 })
    expect(first.max_tokens).toBeUndefined()
    expect(second.temperature).toBeUndefined()
  })

  it('streams deltas (reasoning kept apart) and yields usage once at the end', async () => {
    const body = sse([
      { choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'thinking' } }] },
      { choices: [{ index: 0, delta: { content: 'Hel' } }] },
      { choices: [{ index: 0, delta: { content: 'lo' } }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 2 } },
      '[DONE]',
    ])
    const f = mockFetch(new Response(sseBody(body), { headers: { 'content-type': 'text/event-stream' } }))
    const p = openAiProvider({ baseUrl: 'http://127.0.0.1:1234/v1', model: 'local', fetch: f })
    const chunks = await collect(await p.stream(msgs, { maxTokens: 100 }))
    expect(chunks).toEqual([{ reasoning: 'thinking' }, { text: 'Hel' }, { text: 'lo' }, { usage: { inputTokens: 12, outputTokens: 2, cachedInputTokens: 0 } }])
    const sent = JSON.parse(f.mock.calls[0][1]!.body as string)
    expect(sent).toMatchObject({ stream: true, stream_options: { include_usage: true } })
  })

  it('adapts when the server ignores stream:true and answers JSON', async () => {
    const f = mockFetch(json({ choices: [{ message: { content: 'whole' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    const p = openAiProvider({ baseUrl: 'http://localhost:8080/v1', model: 'm', fetch: f })
    expect(await collect(await p.stream(msgs, { maxTokens: 10 }))).toEqual([{ text: 'whole', usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 } }])
  })

  it('maps HTTP errors: 429 (with Retry-After) → 429, 401 → 400 key message, 500 → 502, network → 502', async () => {
    const p = (r: Response | Error) => {
      const f = vi.fn<typeof fetch>()
      if (r instanceof Error) f.mockRejectedValueOnce(r)
      else f.mockResolvedValueOnce(r)
      return openAiProvider({ baseUrl: 'https://api.groq.com/openai/v1', model: 'm', apiKey: 'gsk_secretkey', fetch: f })
    }
    const err = async (r: Response | Error) => (await p(r).complete(msgs, { maxTokens: 1 }).catch(e => e)) as AiCallError
    const e429 = await err(json({ error: { message: 'Rate limit reached' } }, 429, { 'retry-after': '7' }))
    expect(e429).toBeInstanceOf(AiCallError)
    expect([e429.status, e429.retryAfter]).toEqual([429, 7])
    const e401 = await err(json({ error: { message: 'Invalid API Key' } }, 401))
    expect(e401.status).toBe(400)
    expect(e401.message).toMatch(/API key was rejected/)
    expect(e401.message).not.toContain('gsk_secretkey')
    expect((await err(new Response('boom', { status: 500 }))).status).toBe(502)
    const net = await err(new TypeError('fetch failed: ECONNREFUSED'))
    expect(net.status).toBe(502)
    expect(net.message).toMatch(/cannot reach https:\/\/api\.groq\.com\/openai\/v1/)
    const abort = await err(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
    expect(abort.status).toBe(499)
  })
})

describe('anthropic provider', () => {
  it('maps the system prompt to `system`, sends x-api-key + anthropic-version, no temperature', () => {
    const b = anthropicBody('claude-haiku-5-5', msgs, { maxTokens: 64, temperature: 0, stop: ['\\end'] }, false)
    expect(b).toEqual({
      model: 'claude-haiku-5-5',
      max_tokens: 64,
      system: 'You are a LaTeX assistant.',
      messages: [{ role: 'user', content: 'Complete: a &= ' }],
      stop_sequences: ['\\end'],
      output_config: { effort: 'low' },
    })
    // older model ids get no effort field; reasoning "high" keeps the model default
    expect(anthropicBody('claude-3-5-haiku-latest', msgs, { maxTokens: 1 }, false).output_config).toBeUndefined()
    expect(anthropicBody('claude-sonnet-5-5', msgs, { maxTokens: 1, reasoningEffort: 'high' }, true)).toMatchObject({ stream: true })
    expect(anthropicBody('claude-sonnet-5-5', msgs, { maxTokens: 1, reasoningEffort: 'high' }, true).output_config).toBeUndefined()
  })

  it('complete(): joins text blocks and normalises usage incl. cache reads', async () => {
    const f = mockFetch(
      json({
        content: [
          { type: 'thinking', thinking: '' },
          { type: 'text', text: 'b ' },
          { type: 'text', text: '+ c' },
        ],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 0, output_tokens: 4 },
      }),
    )
    const p = anthropicProvider({ baseUrl: 'https://api.anthropic.com/v1', model: 'claude-haiku-5-5', apiKey: 'sk-ant-xyz12345', fetch: f })
    expect(await p.complete(msgs, { maxTokens: 32 })).toEqual({ text: 'b + c', usage: { inputTokens: 100, outputTokens: 4, cachedInputTokens: 90 } })
    const [url, init] = f.mock.calls[0]
    expect(url).toBe('https://api.anthropic.com/v1/messages')
    const h = init!.headers as Record<string, string>
    expect(h['x-api-key']).toBe('sk-ant-xyz12345')
    expect(h['anthropic-version']).toBe('2023-06-01')
    expect(h.authorization).toBeUndefined()
  })

  it('stream(): message_start / content_block_delta / message_delta → text, reasoning, usage', async () => {
    const events = [
      'event: message_start',
      `data: ${JSON.stringify({ type: 'message_start', message: { id: 'm', usage: { input_tokens: 25, cache_read_input_tokens: 5, output_tokens: 1 } } })}`,
      '',
      'event: ping',
      'data: {"type":"ping"}',
      '',
      `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}`,
      '',
      `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } })}`,
      '',
      `data: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello' } })}`,
      '',
      `data: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: ' world' } })}`,
      '',
      `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 17 } })}`,
      '',
      'data: {"type":"message_stop"}',
      '',
    ].join('\r\n')
    const f = mockFetch(new Response(sseBody(events), { headers: { 'content-type': 'text/event-stream' } }))
    const p = anthropicProvider({ baseUrl: '', model: 'claude-sonnet-5-5', apiKey: 'k-12345678', fetch: f })
    const chunks = await collect(await p.stream(msgs, { maxTokens: 500 }))
    expect(chunks).toEqual([{ reasoning: 'hmm' }, { text: 'Hello' }, { text: ' world' }, { usage: { inputTokens: 30, outputTokens: 17, cachedInputTokens: 5 } }])
    expect(f.mock.calls[0][0]).toBe('https://api.anthropic.com/v1/messages')
  })

  it('stream(): an error event (overloaded) becomes a 429 AiCallError', async () => {
    const events = sse([{ type: 'message_start', message: { usage: { input_tokens: 1 } } }, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }])
    const p = anthropicProvider({ baseUrl: '', model: 'claude-sonnet-5-5', apiKey: 'k-12345678', fetch: mockFetch(new Response(sseBody(events))) })
    const e = (await collect(await p.stream(msgs, { maxTokens: 5 })).catch(err => err)) as AiCallError
    expect(e).toBeInstanceOf(AiCallError)
    expect(e.status).toBe(429)
  })

  it('529 overloaded → 429; 400 → 400 with the API message', async () => {
    const mk = (r: Response) => anthropicProvider({ baseUrl: '', model: 'claude-sonnet-5-5', apiKey: 'k-12345678', fetch: mockFetch(r) })
    const e529 = (await mk(json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 529)).complete(msgs, { maxTokens: 1 }).catch(e => e)) as AiCallError
    expect(e529.status).toBe(429)
    const e400 = (await mk(json({ type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: too large' } }, 400)).complete(msgs, { maxTokens: 1 }).catch(e => e)) as AiCallError
    expect(e400.status).toBe(400)
    expect(e400.message).toContain('max_tokens: too large')
  })
})

describe('sseData', () => {
  it('joins multi-line data, skips comments, flushes a final event without a blank line', async () => {
    const out: string[] = []
    for await (const d of sseData(sseBody(': comment\ndata: a\ndata: b\n\nevent: x\ndata: c'))) out.push(d)
    expect(out).toEqual(['a\nb', 'c'])
  })
})
