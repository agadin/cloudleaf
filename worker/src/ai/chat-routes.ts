/**
 * AI chat panel routes (mounted into aiApp):
 *   POST   /api/cloudleaf/ai/chat                 ChatRequest → SSE stream of ChatEvent (smart model, reasoning "low")
 *   GET    /api/cloudleaf/ai/chats?projectId=…    ChatListResponse (newest first)
 *   GET    /api/cloudleaf/ai/chats/:chatId        ChatDetailResponse
 *   DELETE /api/cloudleaf/ai/chats/:chatId        delete one conversation
 *   DELETE /api/cloudleaf/ai/chats?projectId=…    clear the project's chat history
 */
import { Hono } from 'hono'
import type { AppEnv } from '../contracts'
import { isObjectId } from '../lib/ids'
import type { ChatDetailResponse, ChatEvent, ChatListResponse, ChatRequest } from './shared'
import { AI_BASE } from './shared'
import { classifyError, type StreamChunk } from './ai-client'
import { cooldown } from './ratelimit'
import { estimateTokens } from './tokens'
import { account, aiFor, aiUnavailable, checkLimits, handleAiError, readJson, userIdOf } from './helpers'
import { upstreamRpmFor } from './provider-config'
import { buildChatPrompt, buildOutline, chatTitle, extractFileRefs, resolveRefs, type ChatPromptInput } from './chat-prompt'
import { addMessage, clearProjectChats, createChat, deleteChat, getChat, getMessages, listChats } from './chat-store'
import { chatProjectSource } from './project-source'

export const chatApp = new Hono<AppEnv>()

const HISTORY_MESSAGES = 40
const THINKING_PING_MS = 2000

chatApp.get(`${AI_BASE}/chats`, async c => {
  const projectId = c.req.query('projectId') ?? ''
  if (!isObjectId(projectId)) return c.json({ error: 'projectId required' }, 400)
  const userId = userIdOf(c)
  if (!(await chatProjectSource().canAccess(c.env, userId, projectId))) return c.json({ error: 'not_found' }, 404)
  return c.json({ chats: await listChats(c.env.DB, userId, projectId) } satisfies ChatListResponse)
})

chatApp.get(`${AI_BASE}/chats/:chatId`, async c => {
  const chat = await getChat(c.env.DB, userIdOf(c), c.req.param('chatId'))
  if (!chat) return c.json({ error: 'not_found' }, 404)
  const { projectId: _p, ...summary } = chat
  return c.json({ chat: summary, messages: await getMessages(c.env.DB, chat.id) } satisfies ChatDetailResponse)
})

chatApp.delete(`${AI_BASE}/chats/:chatId`, async c => {
  const ok = await deleteChat(c.env.DB, userIdOf(c), c.req.param('chatId'))
  return ok ? c.body(null, 204) : c.json({ error: 'not_found' }, 404)
})

chatApp.delete(`${AI_BASE}/chats`, async c => {
  const projectId = c.req.query('projectId') ?? ''
  if (!isObjectId(projectId)) return c.json({ error: 'projectId required' }, 400)
  const userId = userIdOf(c)
  if (!(await chatProjectSource().canAccess(c.env, userId, projectId))) return c.json({ error: 'not_found' }, 404)
  const deleted = await clearProjectChats(c.env.DB, userId, projectId)
  return c.json({ deleted })
})

chatApp.post(`${AI_BASE}/chat`, async c => {
  const t0 = Date.now()
  const body = await readJson<ChatRequest>(c)
  if (body instanceof Response) return body
  if (!isObjectId(body.projectId)) return c.json({ error: 'projectId required' }, 400)
  const message = typeof body.message === 'string' ? body.message.trim() : ''
  if (!message) return c.json({ error: 'message required' }, 400)

  const userId = userIdOf(c)
  const db = c.env.DB
  const source = chatProjectSource()
  if (!(await source.canAccess(c.env, userId, body.projectId))) return c.json({ error: 'not_found' }, 404)
  let chat = body.chatId ? await getChat(db, userId, body.chatId) : null
  if (body.chatId && (!chat || chat.projectId !== body.projectId)) return c.json({ error: 'chat_not_found' }, 404)

  const res = await aiFor(c, 'chat')
  if (!res.ai) return aiUnavailable(c, res)
  const ai = res.ai
  const { model } = res.resolved
  const via = { provider: res.resolved.provider, local: res.resolved.local }
  const limited = await checkLimits(c, userId, 'chat', model, upstreamRpmFor(res.resolved))
  if (limited) {
    account(c, { userId, model, kind: 'chat', rateLimited: true, ...via })
    return limited
  }

  // ---- gather context ----
  const ctx = body.context ?? {}
  const input: ChatPromptInput = { message, history: chat ? await getMessages(db, chat.id, HISTORY_MESSAGES) : [], context: ctx }
  const refs = [...new Set([...(Array.isArray(ctx.files) ? ctx.files : []), ...extractFileRefs(message)])].slice(0, 10)
  if (ctx.outline || refs.length) {
    try {
      const docs = await source.listDocs(c.env, body.projectId)
      if (ctx.outline) input.outline = buildOutline(docs)
      if (refs.length) {
        const { found, missing } = resolveRefs(refs, docs.map(d => d.path))
        input.files = found.map(p => ({ path: p, text: docs.find(d => d.path === p)!.lines.join('\n') }))
        input.missing = missing
      }
    } catch (err) {
      console.error('ai chat: reading project docs failed', String(err))
    }
  }
  const prompt = buildChatPrompt(input)

  let chunks: AsyncGenerator<StreamChunk>
  try {
    chunks = await ai.stream(prompt.messages, {
      maxTokens: prompt.maxTokens,
      temperature: 0.3,
      reasoningEffort: 'low',
      signal: c.req.raw.signal,
      metadata: { kind: 'chat' },
    })
  } catch (err) {
    return handleAiError(c, classifyError(err), model, userId, 'chat', via)
  }
  cooldown.noteSuccess(model)

  // persist the user turn only once the model accepted the request (429s are retried by the client)
  if (!chat) chat = { ...(await createChat(db, userId, body.projectId, chatTitle(message))), projectId: body.projectId }
  const chatId = chat.id
  const userMessageId = await addMessage(db, chatId, { role: 'user', content: message, context: prompt.contextUsed })

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const writer = writable.getWriter()
  const enc = new TextEncoder()
  let clientGone = false
  const send = async (ev: ChatEvent) => {
    if (clientGone) return
    try {
      await writer.write(enc.encode(`data: ${JSON.stringify(ev)}\n\n`))
    } catch {
      clientGone = true
    }
  }

  const pump = async () => {
    let raw = ''
    let usage: StreamChunk['usage']
    let lastPing = 0
    await send({ type: 'start', chatId, title: chat!.title, userMessageId, contextUsed: prompt.contextUsed })
    try {
      for await (const ch of chunks) {
        if (ch.usage) usage = ch.usage
        if (ch.reasoning && !raw && Date.now() - lastPing > THINKING_PING_MS) {
          lastPing = Date.now()
          await send({ type: 'thinking' })
        }
        if (ch.text) {
          raw += ch.text
          await send({ type: 'delta', text: ch.text })
        }
      }
      const text = raw.trim()
      const inputTokens = usage?.inputTokens ?? prompt.promptTokens
      const outputTokens = usage?.outputTokens ?? estimateTokens(raw)
      account(c, { userId, model, kind: 'chat', request: true, inputTokens, outputTokens, cachedInputTokens: usage?.cachedInputTokens, ...via })
      const messageId = await addMessage(db, chatId, {
        role: 'assistant',
        content: text || '(no answer)',
        model,
        inputTokens,
        outputTokens,
      })
      await send({ type: 'done', text, messageId, usage: { inputTokens, outputTokens }, model, ms: Date.now() - t0 })
    } catch (err) {
      const e = classifyError(err)
      if (e.status === 429) cooldown.note429(model, e.retryAfter)
      account(c, { userId, model, kind: 'chat', request: true, inputTokens: prompt.promptTokens, outputTokens: estimateTokens(raw), ...via })
      if (raw.trim()) {
        await addMessage(db, chatId, { role: 'assistant', content: raw.trim() + '\n\n*(interrupted)*', model }).catch(() => 0)
      }
      if (e.status !== 499) await send({ type: 'error', status: e.status, message: e.message.slice(0, 300), retryAfter: e.retryAfter })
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
