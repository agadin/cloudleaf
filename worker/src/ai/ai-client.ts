/**
 * Thin wrapper over the Workers AI binding (called directly; AI Gateway options only when AI_GATEWAY_ID is set).
 *
 * Expected response shapes (Cloudflare docs, OpenAI-compatible chat models such as
 * @cf/zai-org/glm-4.7-flash and @cf/deepseek-ai/deepseek-v4.1-flash-1017):
 *   non-streaming: { id, object: "chat.completion", model, choices: [{ index, message: { role, content, reasoning_content? }, finish_reason }],
 *                    usage: { prompt_tokens, completion_tokens, total_tokens, prompt_tokens_details?: { cached_tokens } } }
 *   legacy models:  { response: string, usage?: {...} }
 *   streaming (stream: true → ReadableStream of SSE bytes):
 *     data: {"choices":[{"index":0,"delta":{"content":"..."}}]}\n\n   (legacy: data: {"response":"..."})
 *     data: {"choices":[],"usage":{...}}\n\n   (only with stream_options.include_usage)
 *     data: [DONE]\n\n
 * Errors are thrown as `Error` (InferenceUpstreamError / AiError) whose message carries the code, e.g.
 *   "3040: Capacity temporarily exceeded, please try again." or "3036: Account limited ... daily free allocation",
 *   or a 429 "Too many requests" from the AI Gateway rate limiter.
 */
import type { Env } from '../contracts'
import type { ChatMessage } from './prompts'

export type ReasoningEffort = 'none' | 'low' | 'high'

export interface CallOptions {
  maxTokens: number
  temperature?: number
  reasoningEffort?: ReasoningEffort
  stop?: string[]
  signal?: AbortSignal
  /** AI Gateway cache TTL in seconds (exact-match cache). */
  cacheTtl?: number
  skipCache?: boolean
  metadata?: Record<string, string | number | boolean>
}

export interface AiUsage {
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  /** False when the model did not report usage and we estimated it. */
  reported: boolean
}

export class AiCallError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter?: number,
  ) {
    super(message)
    this.name = 'AiCallError'
  }
}

type AiRunner = {
  run(model: string, inputs: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>
}

/** Build the model-specific input body. */
export function buildModelInput(model: string, messages: ChatMessage[], opts: CallOptions, stream = false): Record<string, unknown> {
  const input: Record<string, unknown> = { messages, temperature: opts.temperature ?? 0 }
  if (opts.stop?.length) input.stop = opts.stop
  if (/deepseek/i.test(model)) {
    // DeepSeek v4.x: max_tokens is deprecated; reasoning on by default → set explicitly.
    input.max_completion_tokens = opts.maxTokens
    input.reasoning_effort = opts.reasoningEffort ?? 'none'
  } else {
    input.max_tokens = opts.maxTokens
    // GLM-4.7-flash / Qwen3-style: reasoning on by default, no effort levels → disable thinking.
    if (/glm|qwen3|kimi/i.test(model) && (opts.reasoningEffort ?? 'none') === 'none') {
      input.chat_template_kwargs = { enable_thinking: false }
    }
  }
  if (stream) {
    input.stream = true
    input.stream_options = { include_usage: true }
  }
  return input
}

function gatewayOptions(env: Env, opts: CallOptions): Record<string, unknown> | undefined {
  if (!env.AI_GATEWAY_ID) return undefined
  const gw: Record<string, unknown> = { id: env.AI_GATEWAY_ID }
  if (opts.skipCache) gw.skipCache = true
  else if (opts.cacheTtl) gw.cacheTtl = opts.cacheTtl
  if (opts.metadata) gw.metadata = opts.metadata
  return gw
}

export function classifyError(err: unknown): AiCallError {
  if (err instanceof AiCallError) return err
  const e = err as { name?: string; message?: string; status?: number }
  const msg = String(e?.message ?? err ?? 'AI error')
  if (e?.name === 'AbortError' || /aborted|AbortError/i.test(msg)) return new AiCallError('aborted', 499)
  const ra = msg.match(/retry[- ]after[":\s]*(\d+)/i)
  const retryAfter = ra ? Number(ra[1]) : undefined
  if (e?.status === 429 || /\b429\b|rate.?limit|too many requests|capacity|\b3036\b|\b3040\b|neurons|daily free allocation/i.test(msg)) {
    return new AiCallError(msg, 429, retryAfter)
  }
  if (e?.status && e.status >= 400 && e.status < 500) return new AiCallError(msg, 400)
  return new AiCallError(msg, 502)
}

function contentToString(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(p => (typeof p === 'string' ? p : String((p as { text?: string })?.text ?? ''))).join('')
  return ''
}

/** Extract the answer text from any of the documented response shapes. */
export function extractText(out: unknown): string {
  if (typeof out === 'string') return out
  const o = out as { choices?: Array<{ message?: { content?: unknown }; text?: string; delta?: { content?: unknown } }>; response?: unknown }
  const choice = o?.choices?.[0]
  if (choice) return contentToString(choice.message?.content ?? choice.delta?.content ?? choice.text ?? '')
  if (typeof o?.response === 'string') return o.response
  return ''
}

export function extractUsage(out: unknown): Omit<AiUsage, 'reported'> | null {
  const u = (out as { usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } })?.usage
  if (!u || typeof u.prompt_tokens !== 'number') return null
  return {
    inputTokens: u.prompt_tokens,
    outputTokens: u.completion_tokens ?? 0,
    cachedInputTokens: u.prompt_tokens_details?.cached_tokens ?? 0,
  }
}

export async function callChat(
  env: Env,
  model: string,
  messages: ChatMessage[],
  opts: CallOptions,
): Promise<{ text: string; usage: Omit<AiUsage, 'reported'> | null }> {
  const ai = env.AI as unknown as AiRunner
  const runOpts: Record<string, unknown> = {}
  const gw = gatewayOptions(env, opts)
  if (gw) runOpts.gateway = gw
  if (opts.signal) runOpts.signal = opts.signal
  try {
    const out = await ai.run(model, buildModelInput(model, messages, opts), runOpts)
    return { text: extractText(out), usage: extractUsage(out) }
  } catch (err) {
    throw classifyError(err)
  }
}

export interface StreamChunk {
  text?: string
  /** Reasoning ("thinking") text the model streams separately — never part of the answer. */
  reasoning?: string
  usage?: Omit<AiUsage, 'reported'>
}

/** Reasoning delta of a streamed chunk (DeepSeek/GLM put it in delta.reasoning_content or delta.reasoning). */
export function extractReasoning(out: unknown): string {
  const d = (out as { choices?: Array<{ delta?: { reasoning_content?: unknown; reasoning?: unknown } }> })?.choices?.[0]?.delta
  const r = d?.reasoning_content ?? d?.reasoning
  return typeof r === 'string' ? r : ''
}

/**
 * Workers AI streams report usage on every chunk (prompt tokens on the first, per-chunk completion
 * tokens after that) and then one aggregate `{"response":"","usage":{...}}` line before [DONE].
 * Take the largest report as the aggregate; if it has no completion tokens, use the per-chunk sum.
 */
export class StreamUsage {
  private best: Omit<AiUsage, 'reported'> | null = null
  private sumOut = 0
  add(u: Omit<AiUsage, 'reported'>): void {
    this.sumOut += u.outputTokens
    if (!this.best || u.inputTokens + u.outputTokens > this.best.inputTokens + this.best.outputTokens) this.best = u
  }
  result(): Omit<AiUsage, 'reported'> | null {
    if (!this.best) return null
    return this.best.outputTokens > 0 ? this.best : { ...this.best, outputTokens: this.sumOut }
  }
}

/** Parse an SSE byte stream from Workers AI into text/reasoning chunks; usage is yielded once, at the end. */
export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncGenerator<StreamChunk> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const usage = new StreamUsage()
  let buf = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (value) buf += decoder.decode(value, { stream: true })
      if (done) buf += decoder.decode()
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0 || (done && buf.length)) {
        let line: string
        if (idx >= 0) {
          line = buf.slice(0, idx)
          buf = buf.slice(idx + 1)
        } else {
          line = buf
          buf = ''
        }
        line = line.replace(/\r$/, '')
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue
        let json: unknown
        try {
          json = JSON.parse(data)
        } catch {
          continue
        }
        const u = extractUsage(json)
        if (u) usage.add(u)
        const text = extractText(json)
        const reasoning = extractReasoning(json)
        if (text || reasoning) yield { ...(text ? { text } : {}), ...(reasoning ? { reasoning } : {}) }
      }
      if (done) break
    }
    const total = usage.result()
    if (total) yield { usage: total }
  } finally {
    reader.releaseLock()
  }
}

export async function streamChat(
  env: Env,
  model: string,
  messages: ChatMessage[],
  opts: CallOptions,
): Promise<AsyncGenerator<StreamChunk>> {
  const ai = env.AI as unknown as AiRunner
  const runOpts: Record<string, unknown> = {}
  const gw = gatewayOptions(env, opts)
  if (gw) runOpts.gateway = gw
  if (opts.signal) runOpts.signal = opts.signal
  let out: unknown
  try {
    out = await ai.run(model, buildModelInput(model, messages, opts, true), runOpts)
  } catch (err) {
    throw classifyError(err)
  }
  if (out instanceof ReadableStream) return parseSse(out as ReadableStream<Uint8Array>)
  // Some models ignore stream:true and return a full object — adapt.
  return (async function* () {
    const text = extractText(out)
    const usage = extractUsage(out)
    yield { ...(text ? { text } : {}), ...(usage ? { usage } : {}) }
  })()
}
