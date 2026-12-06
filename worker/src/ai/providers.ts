/**
 * Pluggable AI providers behind one small interface. Every provider returns the same normalised
 * shapes the routes already used for Workers AI: `{ text, usage }` for one-shot calls and an
 * async generator of `StreamChunk` (text / reasoning deltas, usage once at the end) for streams.
 * Usage is normalised to input/output/cached-input tokens (OpenAI's prompt_tokens/completion_tokens).
 *
 *   workers-ai  the `env.AI` binding (ai-client.ts; unchanged behaviour, incl. AI Gateway options)
 *   openai      any OpenAI-compatible Chat Completions API: POST {baseUrl}/chat/completions
 *               (OpenAI, OpenRouter, Groq, Together, Mistral, Ollama, LM Studio, llama.cpp server)
 *   anthropic   Anthropic Messages API: POST {baseUrl}/messages (x-api-key, anthropic-version)
 *
 * Errors are thrown as AiCallError (status 429 = upstream rate limit / overload, 499 = aborted,
 * 400 = bad request / auth, 502 = anything else), exactly like the Workers AI path.
 */
import type { Env } from '../contracts'
import type { ChatMessage } from './prompts'
import { AiCallError, callChat, extractText, extractUsage, parseSse, streamChat, type AiUsage, type CallOptions, type StreamChunk } from './ai-client'

export type ProviderId = 'workers-ai' | 'openai' | 'anthropic' | 'none'
export const PROVIDER_IDS: readonly ProviderId[] = ['workers-ai', 'openai', 'anthropic', 'none']
/** Features that pick their provider independently. */
export type AiFeature = 'complete' | 'chat' | 'commands'
export const AI_FEATURES: readonly AiFeature[] = ['complete', 'chat', 'commands']

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  'workers-ai': 'Cloudflare Workers AI',
  openai: 'OpenAI-compatible',
  anthropic: 'Anthropic',
  none: 'Off',
}

export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1'
export const OPENAI_BASE_URL = 'https://api.openai.com/v1'
export const ANTHROPIC_VERSION = '2023-06-01'

export type Usage = Omit<AiUsage, 'reported'>
export interface CompleteResult {
  text: string
  usage: Usage | null
}

export interface AiProvider {
  readonly id: Exclude<ProviderId, 'none'>
  readonly model: string
  complete(messages: ChatMessage[], opts: CallOptions): Promise<CompleteResult>
  stream(messages: ChatMessage[], opts: CallOptions): Promise<AsyncGenerator<StreamChunk>>
}

/** Where an openai/anthropic provider sends requests. */
export interface HttpTarget {
  baseUrl: string
  model: string
  apiKey?: string
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof fetch
}

// ---------------------------------------------------------------------------
// Workers AI (unchanged path)

export function workersAiProvider(env: Env, model: string): AiProvider {
  return {
    id: 'workers-ai',
    model,
    complete: (messages, opts) => callChat(env, model, messages, opts),
    stream: (messages, opts) => streamChat(env, model, messages, opts),
  }
}

// ---------------------------------------------------------------------------
// shared HTTP helpers

const trimSlash = (u: string) => u.replace(/\/+$/, '')

async function httpError(res: Response, label: string): Promise<AiCallError> {
  let detail = ''
  try {
    const text = await res.text()
    try {
      const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
      detail = typeof j.error === 'string' ? j.error : j.error?.message || j.message || text
    } catch {
      detail = text
    }
  } catch {
    // body unreadable
  }
  detail = detail.replace(/\s+/g, ' ').trim().slice(0, 240)
  const ra = Number(res.headers.get('retry-after'))
  const retryAfter = Number.isFinite(ra) && ra > 0 ? Math.ceil(ra) : undefined
  const msg = `${label} ${res.status}${detail ? `: ${detail}` : ''}`
  // 529 = Anthropic "overloaded"; treat like capacity (cooldown + retry), as Workers AI 3040 is
  if (res.status === 429 || res.status === 529 || res.status === 503) return new AiCallError(msg, 429, retryAfter)
  if (res.status === 401 || res.status === 403) return new AiCallError(`${label}: the API key was rejected (${res.status}).${detail ? ' ' + detail : ''}`, 400)
  if (res.status === 404) return new AiCallError(`${label} 404: check the base URL and model name.${detail ? ' ' + detail : ''}`, 400)
  if (res.status >= 400 && res.status < 500) return new AiCallError(msg, 400)
  return new AiCallError(msg, 502)
}

async function doFetch(target: HttpTarget, url: string, init: RequestInit, label: string): Promise<Response> {
  const f = target.fetch ?? fetch
  let res: Response
  try {
    res = await f(url, init)
  } catch (err) {
    const e = err as { name?: string; message?: string }
    if (e?.name === 'AbortError' || e?.name === 'TimeoutError' || /aborted/i.test(String(e?.message))) {
      if (e?.name === 'TimeoutError') throw new AiCallError(`${label}: request timed out`, 502)
      throw new AiCallError('aborted', 499)
    }
    throw new AiCallError(`${label}: cannot reach ${trimSlash(target.baseUrl)} (${String(e?.message ?? err).slice(0, 160)})`, 502)
  }
  if (!res.ok) throw await httpError(res, label)
  return res
}

/** `data:` payloads of an SSE byte stream (multi-line data joined with \n; comments and other fields skipped). */
export async function* sseData(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let data: string[] = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (value) buf += decoder.decode(value, { stream: true })
      if (done) buf += decoder.decode() + '\n\n'
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '')
        buf = buf.slice(idx + 1)
        if (line === '') {
          if (data.length) yield data.join('\n')
          data = []
        } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
      }
      if (done) break
    }
  } finally {
    reader.releaseLock()
  }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible Chat Completions

/** Request body for /chat/completions. `quirks` adapt to servers that reject a parameter. */
export function openAiBody(model: string, messages: ChatMessage[], opts: CallOptions, stream: boolean, quirks: { maxCompletionTokens?: boolean; noTemperature?: boolean } = {}): Record<string, unknown> {
  const body: Record<string, unknown> = { model, messages }
  if (quirks.maxCompletionTokens) body.max_completion_tokens = opts.maxTokens
  else body.max_tokens = opts.maxTokens
  if (!quirks.noTemperature && opts.temperature !== undefined) body.temperature = opts.temperature
  if (opts.stop?.length) body.stop = opts.stop
  if (stream) {
    body.stream = true
    body.stream_options = { include_usage: true }
  }
  return body
}

export function openAiProvider(target: HttpTarget): AiProvider {
  const label = 'AI provider'
  const url = `${trimSlash(target.baseUrl)}/chat/completions`
  const official = /^https:\/\/api\.openai\.com\//.test(url)
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`

  // OpenAI's reasoning models reject max_tokens / non-default temperature: retry once without them.
  const send = async (messages: ChatMessage[], opts: CallOptions, stream: boolean) => {
    let quirks = { maxCompletionTokens: official, noTemperature: false }
    for (let attempt = 0; ; attempt++) {
      try {
        return await doFetch(target, url, { method: 'POST', headers, body: JSON.stringify(openAiBody(target.model, messages, opts, stream, quirks)), signal: opts.signal }, label)
      } catch (err) {
        const e = err as AiCallError
        if (attempt === 0 && e.status === 400 && /temperature/i.test(e.message)) quirks = { ...quirks, noTemperature: true }
        else if (attempt === 0 && e.status === 400 && /max_tokens|max_completion_tokens/i.test(e.message)) quirks = { ...quirks, maxCompletionTokens: !quirks.maxCompletionTokens }
        else throw err
      }
    }
  }

  return {
    id: 'openai',
    model: target.model,
    async complete(messages, opts) {
      const res = await send(messages, opts, false)
      let out: unknown
      try {
        out = await res.json()
      } catch {
        throw new AiCallError(`${label}: response was not JSON`, 502)
      }
      return { text: extractText(out), usage: extractUsage(out) }
    },
    async stream(messages, opts) {
      const res = await send(messages, opts, true)
      const type = res.headers.get('content-type') ?? ''
      if (!res.body) throw new AiCallError(`${label}: empty response`, 502)
      if (/json/i.test(type) && !/event-stream/i.test(type)) {
        // server ignored stream:true
        const out = await res.json()
        return (async function* () {
          const text = extractText(out)
          const usage = extractUsage(out)
          yield { ...(text ? { text } : {}), ...(usage ? { usage } : {}) }
        })()
      }
      return parseSse(res.body)
    },
  }
}

// ---------------------------------------------------------------------------
// Anthropic Messages API

/** Models that take `output_config.effort` (Claude 4.6+ generation). Older ids get no effort field. */
const EFFORT_MODELS = /^claude-(?:opus|sonnet|haiku|fable|mythos)-(?:5|4-[6-9])(?:-|$)/

export function anthropicBody(model: string, messages: ChatMessage[], opts: CallOptions, stream: boolean): Record<string, unknown> {
  const system = messages
    .filter(m => m.role === 'system')
    .map(m => m.content)
    .join('\n\n')
  const turns = messages.filter(m => m.role !== 'system').map(m => ({ role: m.role, content: m.content }))
  if (!turns.length || turns[0].role !== 'user') turns.unshift({ role: 'user', content: '(start)' })
  const body: Record<string, unknown> = { model, max_tokens: opts.maxTokens, messages: turns }
  if (system) body.system = system
  if (opts.stop?.length) body.stop_sequences = opts.stop
  // No `temperature`: current Claude models reject non-default sampling values. Thinking stays at the
  // model default; low effort keeps short tasks (inline completion, fixes) fast.
  if (EFFORT_MODELS.test(model) && (opts.reasoningEffort ?? 'none') !== 'high') body.output_config = { effort: 'low' }
  if (stream) body.stream = true
  return body
}

interface AnthropicUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export function anthropicUsage(u: AnthropicUsage | undefined, prev?: Usage): Usage | null {
  if (!u && !prev) return null
  const cached = u?.cache_read_input_tokens ?? prev?.cachedInputTokens ?? 0
  const input =
    u?.input_tokens !== undefined ? u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) : (prev?.inputTokens ?? 0)
  return { inputTokens: input, outputTokens: u?.output_tokens ?? prev?.outputTokens ?? 0, cachedInputTokens: cached }
}

export function anthropicProvider(target: HttpTarget): AiProvider {
  const label = 'Anthropic'
  const url = `${trimSlash(target.baseUrl || ANTHROPIC_BASE_URL)}/messages`
  const headers: Record<string, string> = { 'content-type': 'application/json', 'anthropic-version': ANTHROPIC_VERSION, accept: 'application/json' }
  if (target.apiKey) headers['x-api-key'] = target.apiKey
  const post = (body: Record<string, unknown>, signal?: AbortSignal) =>
    doFetch(target, url, { method: 'POST', headers, body: JSON.stringify(body), signal }, label)

  return {
    id: 'anthropic',
    model: target.model,
    async complete(messages, opts) {
      const res = await post(anthropicBody(target.model, messages, opts, false), opts.signal)
      const out = (await res.json()) as { content?: Array<{ type: string; text?: string }>; usage?: AnthropicUsage; stop_reason?: string }
      const text = (out.content ?? [])
        .filter(b => b.type === 'text')
        .map(b => b.text ?? '')
        .join('')
      if (!text && out.stop_reason === 'refusal') throw new AiCallError('Anthropic: the model declined this request.', 400)
      return { text, usage: anthropicUsage(out.usage) }
    },
    async stream(messages, opts) {
      const res = await post(anthropicBody(target.model, messages, opts, true), opts.signal)
      if (!res.body) throw new AiCallError(`${label}: empty response`, 502)
      return parseAnthropicSse(res.body)
    },
  }
}

/** Anthropic streaming events → StreamChunk (usage from message_start + message_delta, yielded once at the end). */
export async function* parseAnthropicSse(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamChunk> {
  let usage: Usage | null = null
  for await (const data of sseData(body)) {
    let ev: {
      type?: string
      message?: { usage?: AnthropicUsage }
      delta?: { type?: string; text?: string; thinking?: string; stop_reason?: string }
      usage?: AnthropicUsage
      error?: { type?: string; message?: string }
    }
    try {
      ev = JSON.parse(data)
    } catch {
      continue
    }
    switch (ev.type) {
      case 'message_start':
        usage = anthropicUsage(ev.message?.usage)
        break
      case 'content_block_delta':
        if (ev.delta?.type === 'text_delta' && ev.delta.text) yield { text: ev.delta.text }
        else if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) yield { reasoning: ev.delta.thinking }
        break
      case 'message_delta':
        // output_tokens here is cumulative; input fields, when present, are too
        usage = anthropicUsage(ev.usage, usage ?? undefined)
        break
      case 'error': {
        const t = ev.error?.type ?? 'error'
        const msg = `Anthropic: ${ev.error?.message ?? t}`
        throw new AiCallError(msg, t === 'overloaded_error' || t === 'rate_limit_error' ? 429 : 502)
      }
    }
  }
  if (usage) yield { usage }
}

// ---------------------------------------------------------------------------

export function makeProvider(env: Env, provider: Exclude<ProviderId, 'none'>, target: HttpTarget): AiProvider {
  if (provider === 'workers-ai') return workersAiProvider(env, target.model)
  if (provider === 'anthropic') return anthropicProvider(target)
  return openAiProvider(target)
}
