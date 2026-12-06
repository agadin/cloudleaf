/** Per-project AI chat history in D1 (worker/migrations/0700_ai_chat.sql). */
import { newObjectId } from '../lib/ids'
import type { ChatMessageView, ChatSummary } from './shared'

interface ChatRow {
  id: string
  title: string
  created_at: number
  updated_at: number
}
interface MessageRow {
  id: number
  role: 'user' | 'assistant'
  content: string
  context_json: string | null
  model: string | null
  created_at: number
}

const MAX_CHATS_LISTED = 50
const MAX_MESSAGES_RETURNED = 200

const toSummary = (r: ChatRow): ChatSummary => ({ id: r.id, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at })

export async function listChats(db: D1Database, userId: string, projectId: string): Promise<ChatSummary[]> {
  const rs = await db
    .prepare('SELECT id, title, created_at, updated_at FROM ai_chats WHERE user_id = ?1 AND project_id = ?2 ORDER BY updated_at DESC LIMIT ?3')
    .bind(userId, projectId, MAX_CHATS_LISTED)
    .all<ChatRow>()
  return (rs.results ?? []).map(toSummary)
}

export async function getChat(db: D1Database, userId: string, chatId: string): Promise<(ChatSummary & { projectId: string }) | null> {
  const r = await db
    .prepare('SELECT id, project_id, title, created_at, updated_at FROM ai_chats WHERE id = ?1 AND user_id = ?2')
    .bind(chatId, userId)
    .first<ChatRow & { project_id: string }>()
  return r ? { ...toSummary(r), projectId: r.project_id } : null
}

export async function createChat(db: D1Database, userId: string, projectId: string, title: string, now = Date.now()): Promise<ChatSummary> {
  const id = newObjectId()
  await db
    .prepare('INSERT INTO ai_chats (id, user_id, project_id, title, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)')
    .bind(id, userId, projectId, title, now)
    .run()
  return { id, title, createdAt: now, updatedAt: now }
}

export async function getMessages(db: D1Database, chatId: string, limit = MAX_MESSAGES_RETURNED): Promise<ChatMessageView[]> {
  // newest `limit` messages, returned oldest first
  const rs = await db
    .prepare(
      'SELECT id, role, content, context_json, model, created_at FROM ai_chat_messages WHERE chat_id = ?1 ORDER BY id DESC LIMIT ?2',
    )
    .bind(chatId, limit)
    .all<MessageRow>()
  return (rs.results ?? []).reverse().map(r => {
    const m: ChatMessageView = { id: r.id, role: r.role, content: r.content, createdAt: r.created_at }
    if (r.context_json) {
      try {
        m.context = JSON.parse(r.context_json)
      } catch {
        // ignore malformed
      }
    }
    if (r.model) m.model = r.model
    return m
  })
}

export async function addMessage(
  db: D1Database,
  chatId: string,
  msg: { role: 'user' | 'assistant'; content: string; context?: string[]; model?: string; inputTokens?: number; outputTokens?: number },
  now = Date.now(),
): Promise<number> {
  const [ins] = await db.batch([
    db
      .prepare(
        'INSERT INTO ai_chat_messages (chat_id, role, content, context_json, model, input_tokens, output_tokens, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) RETURNING id',
      )
      .bind(
        chatId,
        msg.role,
        msg.content,
        msg.context ? JSON.stringify(msg.context) : null,
        msg.model ?? null,
        Math.round(msg.inputTokens ?? 0),
        Math.round(msg.outputTokens ?? 0),
        now,
      ),
    db.prepare('UPDATE ai_chats SET updated_at = ?2 WHERE id = ?1').bind(chatId, now),
  ])
  const row = (ins.results as Array<{ id: number }> | undefined)?.[0]
  return row?.id ?? 0
}

export async function deleteChat(db: D1Database, userId: string, chatId: string): Promise<boolean> {
  const chat = await getChat(db, userId, chatId)
  if (!chat) return false
  await db.batch([
    db.prepare('DELETE FROM ai_chat_messages WHERE chat_id = ?1').bind(chatId),
    db.prepare('DELETE FROM ai_chats WHERE id = ?1').bind(chatId),
  ])
  return true
}

export async function clearProjectChats(db: D1Database, userId: string, projectId: string): Promise<number> {
  const [, del] = await db.batch([
    db
      .prepare('DELETE FROM ai_chat_messages WHERE chat_id IN (SELECT id FROM ai_chats WHERE user_id = ?1 AND project_id = ?2)')
      .bind(userId, projectId),
    db.prepare('DELETE FROM ai_chats WHERE user_id = ?1 AND project_id = ?2').bind(userId, projectId),
  ])
  return del.meta?.changes ?? 0
}
