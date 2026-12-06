/**
 * Cloudleaf AI routes (mounted at "/" by worker/src/index.ts, behind authMiddleware):
 *   POST /api/cloudleaf/ai/complete   inline ghost-text completion (JSON)
 *   POST /api/cloudleaf/ai/command    palette command on selection/cursor (SSE stream of CommandEvent)
 *   POST /api/cloudleaf/ai/fix-error  compile-error fix → line patch (JSON)
 *   GET  /api/cloudleaf/ai/usage      usage meter (tokens / est. $ today & this month)
 *   chat panel routes (POST /chat SSE, GET/DELETE /chats…) live in chat-routes.ts and are mounted below.
 */
import { Hono } from 'hono'
import type { AppEnv } from '../contracts'
import type {
  CommandEvent,
  CommandRequest,
  CompleteRequest,
  CompleteResponse,
  FixErrorRequest,
  FixErrorResponse,
} from './shared'
import { AI_BASE, cleanBlockOutput, cleanInlineCompletion, minimalLinePatch, parseFixOutput } from './shared'
import { buildCommandPrompt, buildFixErrorPrompt, buildInlinePrompt, stripLineNumbers } from './prompts'
import { classifyError } from './ai-client'
import { cooldown } from './ratelimit'
import { getUsage } from './usage'
import { estimateTokens } from './tokens'
import { account, aiFor, aiUnavailable, checkLimits, handleAiError, readJson, userIdOf } from './helpers'
import { upstreamRpmFor } from './provider-config'
import { chatApp } from './chat-routes'

const INLINE_CACHE_TTL_S = 3600

export const aiApp = new Hono<AppEnv>()

/** Tiny in-isolate LRU for inline completions (exact prompt match). */
class Lru<V> {
  private map = new Map<string, { v: V; exp: number }>()
  constructor(private max = 500, private ttlMs = 10 * 60_000) {}
  get(k: string): V | undefined {
    const e = this.map.get(k)
    if (!e) return undefined
    if (e.exp < Date.now()) {
      this.map.delete(k)
      return undefined
    }
    this.map.delete(k)
    this.map.set(k, e)
    return e.v
  }
  set(k: string, v: V): void {
    this.map.delete(k)
    this.map.set(k, { v, exp: Date.now() + this.ttlMs })
    if (this.map.size > this.max) {
      const first = this.map.keys().next().value
      if (first !== undefined) this.map.delete(first)
    }
  }
  clear(): void {
    this.map.clear()
  }
}
export const inlineCache = new Lru<string>()

/** FNV-1a 32-bit ×2 (cheap, non-crypto) cache key. */
export function hashKey(s: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 16777619)
    h2 = Math.imul(h2 ^ ch, 2246822519)
  }
  return (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16) + s.length.toString(16)
}

// ---------- routes ----------

aiApp.post(`${AI_BASE}/complete`, async c => {
  const body = await readJson<CompleteRequest>(c)
  if (body instanceof Response) return body
  const res = await aiFor(c, 'inline')
  const { model } = res.resolved
  const via = { provider: res.resolved.provider, local: res.resolved.local }
  const empty: CompleteResponse = { completion: '', cached: false, model, usage: { inputTokens: 0, outputTokens: 0 } }
  if (typeof body.prefix !== 'string') return c.json({ error: 'prefix required' }, 400)
  if (body.mode === 'off' && !body.manual) return c.json(empty)
  // AI switched off: ghost text just stays empty (an explicit Alt+\ request gets the reason)
  if (!res.ai) return res.error?.code === 'ai_disabled' && !body.manual ? c.json(empty) : aiUnavailable(c, res)
  const ai = res.ai

  const userId = userIdOf(c)
  const prompt = buildInlinePrompt(body)
  const scope = res.resolved.provider === 'workers-ai' ? '' : `${res.resolved.provider}\u0000${res.resolved.baseUrl}\u0000`
  const key = hashKey(scope + model + '\u0000' + JSON.stringify(prompt.messages))
  const hit = inlineCache.get(key)
  if (hit !== undefined) {
    account(c, { userId, model, kind: 'inline', cacheHit: true, ...via })
    return c.json({ ...empty, completion: hit, cached: true } satisfies CompleteResponse)
  }

  const limited = await checkLimits(c, userId, 'inline', model, upstreamRpmFor(res.resolved))
  if (limited) {
    account(c, { userId, model, kind: 'inline', rateLimited: true, ...via })
    return limited
  }

  try {
    const { text, usage } = await ai.complete(prompt.messages, {
      maxTokens: prompt.maxTokens,
      temperature: 0,
      reasoningEffort: 'none',
      signal: c.req.raw.signal,
      cacheTtl: INLINE_CACHE_TTL_S,
      metadata: { kind: 'inline' },
    })
    cooldown.noteSuccess(model)
    const completion = cleanInlineCompletion(text, { prefix: prompt.prefix, suffix: prompt.suffix })
    const inputTokens = usage?.inputTokens ?? prompt.promptTokens
    const outputTokens = usage?.outputTokens ?? estimateTokens(text)
    account(c, { userId, model, kind: 'inline', request: true, inputTokens, outputTokens, cachedInputTokens: usage?.cachedInputTokens, ...via })
    inlineCache.set(key, completion)
    return c.json({ completion, cached: false, model, usage: { inputTokens, outputTokens } } satisfies CompleteResponse)
  } catch (err) {
    return handleAiError(c, classifyError(err), model, userId, 'inline', via)
  }
})

aiApp.post(`${AI_BASE}/command`, async c => {
  const body = await readJson<CommandRequest>(c)
  if (body instanceof Response) return body
  if (typeof body.selection !== 'string') return c.json({ error: 'selection required' }, 400)
  if ((!body.preset || body.preset === 'free') && !body.instruction?.trim()) return c.json({ error: 'instruction required' }, 400)

  const userId = userIdOf(c)
  const res = await aiFor(c, 'command')
  if (!res.ai) return aiUnavailable(c, res)
  const ai = res.ai
  const { model } = res.resolved
  const via = { provider: res.resolved.provider, local: res.resolved.local }
  const limited = await checkLimits(c, userId, 'command', model, upstreamRpmFor(res.resolved))
  if (limited) {
    account(c, { userId, model, kind: 'command', rateLimited: true, ...via })
    return limited
  }
  const prompt = buildCommandPrompt(body)

  let chunks: AsyncGenerator<{ text?: string; usage?: { inputTokens: number; outputTokens: number; cachedInputTokens: number } }>
  try {
    chunks = await ai.stream(prompt.messages, {
      maxTokens: prompt.maxTokens,
      temperature: 0.2,
      reasoningEffort: 'none',
      signal: c.req.raw.signal,
      metadata: { kind: 'command' },
    })
  } catch (err) {
    return handleAiError(c, classifyError(err), model, userId, 'command', via)
  }
  cooldown.noteSuccess(model)

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const writer = writable.getWriter()
  const enc = new TextEncoder()
  const send = (ev: CommandEvent) => writer.write(enc.encode(`data: ${JSON.stringify(ev)}\n\n`))

  const pump = async () => {
    let raw = ''
    let usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | undefined
    try {
      for await (const ch of chunks) {
        if (ch.usage) usage = ch.usage
        if (ch.text) {
          raw += ch.text
          await send({ type: 'delta', text: ch.text })
        }
      }
      const inputTokens = usage?.inputTokens ?? prompt.promptTokens
      const outputTokens = usage?.outputTokens ?? estimateTokens(raw)
      account(c, { userId, model, kind: 'command', request: true, inputTokens, outputTokens, cachedInputTokens: usage?.cachedInputTokens, ...via })
      await send({ type: 'done', text: cleanBlockOutput(raw), usage: { inputTokens, outputTokens }, model })
    } catch (err) {
      const e = classifyError(err)
      if (e.status === 429) cooldown.note429(model, e.retryAfter)
      account(c, { userId, model, kind: 'command', request: true, inputTokens: prompt.promptTokens, outputTokens: estimateTokens(raw), ...via })
      if (e.status !== 499) await send({ type: 'error', status: e.status, message: e.message.slice(0, 300), retryAfter: e.retryAfter }).catch(() => {})
    } finally {
      await writer.close().catch(() => {})
    }
  }
  const done = pump()
  try {
    c.executionCtx.waitUntil(done)
  } catch {
    // unit tests: no ExecutionContext; the stream consumer drives the pump
  }
  return new Response(readable, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' },
  })
})

aiApp.post(`${AI_BASE}/fix-error`, async c => {
  const body = await readJson<FixErrorRequest>(c)
  if (body instanceof Response) return body
  if (!body.error?.message || !Array.isArray(body.excerpt?.lines)) return c.json({ error: 'error and excerpt required' }, 400)

  const userId = userIdOf(c)
  const res = await aiFor(c, 'fix')
  if (!res.ai) return aiUnavailable(c, res)
  const ai = res.ai
  const { model } = res.resolved
  const via = { provider: res.resolved.provider, local: res.resolved.local }
  const limited = await checkLimits(c, userId, 'fix', model, upstreamRpmFor(res.resolved))
  if (limited) {
    account(c, { userId, model, kind: 'fix', rateLimited: true, ...via })
    return limited
  }
  const prompt = buildFixErrorPrompt(body)
  try {
    const { text, usage } = await ai.complete(prompt.messages, {
      maxTokens: prompt.maxTokens,
      temperature: 0,
      reasoningEffort: 'low',
      signal: c.req.raw.signal,
      cacheTtl: body.retry ? undefined : 3600,
      skipCache: !!body.retry,
      metadata: { kind: 'fix' },
    })
    cooldown.noteSuccess(model)
    const inputTokens = usage?.inputTokens ?? prompt.promptTokens
    const outputTokens = usage?.outputTokens ?? estimateTokens(text)
    account(c, { userId, model, kind: 'fix', request: true, inputTokens, outputTokens, cachedInputTokens: usage?.cachedInputTokens, ...via })

    const { explanation, corrected } = parseFixOutput(text)
    const original = body.excerpt.lines.slice(0, 80)
    const startLine = Math.max(1, Math.floor(body.excerpt.startLine))
    const correctedLines = padBlankEdges(original, stripLineNumbers(corrected.split('\n')))
    // Refuse to build a patch from a fragment: it would delete the rest of the excerpt.
    const plausible = corrected.trim().length > 0 && (original.length <= 4 || correctedLines.length >= original.length * 0.6)
    let patch = plausible ? minimalLinePatch(original, correctedLines, startLine) : null
    // A patch that only adds/removes blank lines is noise (seen when the model says the fix is elsewhere).
    if (patch) {
      const removed = original.slice(patch.fromLine - startLine, patch.toLine - startLine + 1)
      if ([...removed, ...patch.newLines].every(l => !l.trim())) patch = null
    }
    const res: FixErrorResponse = { explanation, patch, corrected: correctedLines, model, usage: { inputTokens, outputTokens } }
    return c.json(res)
  } catch (err) {
    return handleAiError(c, classifyError(err), model, userId, 'fix', via)
  }
})

aiApp.get(`${AI_BASE}/usage`, async c => {
  const [inline, smart] = await Promise.all([aiFor(c, 'inline'), aiFor(c, 'command')])
  const models = { inline: inline.resolved.model, smart: smart.resolved.model }
  try {
    return c.json(await getUsage(c.env.DB, userIdOf(c), models))
  } catch (err) {
    console.error('ai usage read failed', String(err))
    return c.json({ error: 'usage_unavailable', message: 'Run the D1 migration 0100_ai_usage.sql' }, 503)
  }
})

aiApp.route('/', chatApp)

/** Models often drop the excerpt's leading/trailing blank lines; restore them so they are not deleted. */
export function padBlankEdges(original: string[], corrected: string[]): string[] {
  const lead = (a: string[]) => a.findIndex(l => l.trim() !== '')
  const trail = (a: string[]) => {
    let n = 0
    while (n < a.length && !a[a.length - 1 - n].trim()) n++
    return n
  }
  if (!corrected.some(l => l.trim())) return corrected
  const out = [...corrected]
  const missingLead = lead(original) - lead(out)
  if (missingLead > 0) out.unshift(...Array(missingLead).fill(''))
  const missingTrail = trail(original) - trail(out)
  if (missingTrail > 0) out.push(...Array(missingTrail).fill(''))
  return out
}
