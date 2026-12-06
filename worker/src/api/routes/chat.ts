/** Project chat + review-panel threads / track changes (Overleaf web API; track-changes module). */
import { getUsersByIds, personalInfo, type UserRow } from '../db'
import { emitToRoom, projectDO } from '../do'
import { isHexId, jsonBody, requireProject, router, type C } from '../http'
import { newObjectId } from '../../lib/ids'
import { ApiError } from '../ops'

export const chatApp = router()

interface MsgRow {
  id: string
  thread_id: string | null
  user_id: string | null
  content: string
  timestamp: number
  edited_at: number | null
}

function formatMessage(m: MsgRow, users: Map<string, UserRow>) {
  const u = m.user_id ? users.get(m.user_id) : undefined
  const out: Record<string, unknown> = { id: m.id, content: m.content, timestamp: m.timestamp, user_id: m.user_id }
  if (u) out.user = personalInfo(u)
  if (m.edited_at) out.edited_at = m.edited_at
  return out
}

const MAX_MESSAGE_LENGTH = 10 * 1024
const content = (v: unknown) => {
  if (typeof v !== 'string' || !v.trim()) throw new ApiError(400, { message: 'No content provided' })
  if (v.length > MAX_MESSAGE_LENGTH) throw new ApiError(400, { message: 'Content too long (> 10240 bytes)' })
  return v
}

// ---------- global chat ----------
chatApp.get('/project/:id{[0-9a-f]+}/messages', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 100)
  const before = Number(c.req.query('before'))
  const rs = await c.env.DB.prepare(
    `SELECT * FROM chat_messages WHERE project_id = ? AND thread_id IS NULL ${before ? 'AND timestamp < ?' : ''} ORDER BY timestamp DESC LIMIT ?`,
  )
    .bind(...(before ? [id, before, limit] : [id, limit]))
    .all<MsgRow>()
  const users = await getUsersByIds(c.env.DB, rs.results.map(m => m.user_id ?? ''))
  return c.json(rs.results.map(m => formatMessage(m, users)))
})

chatApp.post('/project/:id{[0-9a-f]+}/messages', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const b = await jsonBody(c)
  const msg: MsgRow = { id: newObjectId(), thread_id: null, user_id: c.var.user.id, content: content(b.content), timestamp: Date.now(), edited_at: null }
  await c.env.DB.prepare('INSERT INTO chat_messages (id, project_id, thread_id, user_id, content, timestamp) VALUES (?, ?, NULL, ?, ?, ?)')
    .bind(msg.id, id, msg.user_id, msg.content, msg.timestamp)
    .run()
  await emitToRoom(c.env, id, 'new-chat-message', {
    id: msg.id,
    content: msg.content,
    timestamp: msg.timestamp,
    user_id: msg.user_id,
    user: personalInfo(c.var.user),
    clientId: b.client_id,
  })
  return c.body(null, 204)
})

async function ownMessage(c: C, projectId: string, messageId: string, threadId: string | null) {
  const m = await c.env.DB.prepare(`SELECT * FROM chat_messages WHERE id = ? AND project_id = ? AND thread_id ${threadId ? '= ?' : 'IS NULL'}`)
    .bind(...(threadId ? [messageId, projectId, threadId] : [messageId, projectId]))
    .first<MsgRow>()
  if (!m) throw new ApiError(404)
  return m
}

chatApp.post('/project/:id{[0-9a-f]+}/messages/:messageId/edit', async c => {
  const { id, messageId } = c.req.param()
  await requireProject(c, id, 'read')
  const m = await ownMessage(c, id, messageId, null)
  if (m.user_id !== c.var.user.id) throw new ApiError(403)
  const text = content((await jsonBody(c)).content)
  await c.env.DB.prepare('UPDATE chat_messages SET content = ?, edited_at = ? WHERE id = ?').bind(text, Date.now(), messageId).run()
  await emitToRoom(c.env, id, 'edit-global-message', { messageId, userId: c.var.user.id, content: text })
  return c.body(null, 204)
})

chatApp.delete('/project/:id{[0-9a-f]+}/messages/:messageId', async c => {
  const { id, messageId } = c.req.param()
  await requireProject(c, id, 'read')
  const m = await ownMessage(c, id, messageId, null)
  if (m.user_id !== c.var.user.id) throw new ApiError(403)
  await c.env.DB.prepare('DELETE FROM chat_messages WHERE id = ?').bind(messageId).run()
  await emitToRoom(c.env, id, 'delete-global-message', { messageId, userId: c.var.user.id })
  return c.body(null, 204)
})

// ---------- review threads ----------
chatApp.get('/project/:id{[0-9a-f]+}/threads', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const [msgs, threads] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM chat_messages WHERE project_id = ? AND thread_id IS NOT NULL ORDER BY timestamp ASC').bind(id).all<MsgRow>(),
    c.env.DB.prepare('SELECT * FROM comment_threads WHERE project_id = ?').bind(id).all<{ thread_id: string; resolved_by: string | null; resolved_at: number | null }>(),
  ])
  const users = await getUsersByIds(c.env.DB, [...msgs.results.map(m => m.user_id ?? ''), ...threads.results.map(t => t.resolved_by ?? '')])
  const out: Record<string, any> = {}
  const get = (tid: string) => (out[tid] ??= { messages: [] })
  for (const t of threads.results) {
    if (t.resolved_at == null) continue
    const th = get(t.thread_id)
    th.resolved = true
    th.resolved_at = new Date(t.resolved_at).toISOString()
    th.resolved_by_user_id = t.resolved_by
    const u = t.resolved_by ? users.get(t.resolved_by) : undefined
    if (u) th.resolved_by_user = personalInfo(u)
  }
  for (const m of msgs.results) get(m.thread_id!).messages.push(formatMessage(m, users))
  // threads with no messages are not returned by chat (groupMessagesByThreads)
  for (const k of Object.keys(out)) if (out[k].messages.length === 0) delete out[k]
  return c.json(out)
})

chatApp.post('/project/:id{[0-9a-f]+}/thread/:threadId/messages', async c => {
  const { id, threadId } = c.req.param()
  if (!isHexId(threadId)) throw new ApiError(400)
  await requireProject(c, id, 'read')
  const text = content((await jsonBody(c)).content)
  const msg: MsgRow = { id: newObjectId(), thread_id: threadId, user_id: c.var.user.id, content: text, timestamp: Date.now(), edited_at: null }
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT OR IGNORE INTO comment_threads (project_id, thread_id) VALUES (?, ?)').bind(id, threadId),
    c.env.DB.prepare('INSERT INTO chat_messages (id, project_id, thread_id, user_id, content, timestamp) VALUES (?, ?, ?, ?, ?, ?)').bind(
      msg.id, id, threadId, msg.user_id, text, msg.timestamp,
    ),
  ])
  await emitToRoom(c.env, id, 'new-comment', threadId, {
    id: msg.id,
    content: text,
    timestamp: msg.timestamp,
    user_id: msg.user_id,
    user: personalInfo(c.var.user),
  })
  return c.body(null, 204)
})

chatApp.post('/project/:id{[0-9a-f]+}/thread/:threadId/messages/:messageId/edit', async c => {
  const { id, threadId, messageId } = c.req.param()
  await requireProject(c, id, 'read')
  const m = await ownMessage(c, id, messageId, threadId)
  if (m.user_id !== c.var.user.id) throw new ApiError(403)
  const text = content((await jsonBody(c)).content)
  await c.env.DB.prepare('UPDATE chat_messages SET content = ?, edited_at = ? WHERE id = ?').bind(text, Date.now(), messageId).run()
  await emitToRoom(c.env, id, 'edit-message', threadId, messageId, text)
  return c.body(null, 204)
})

async function deleteThreadMessage(c: C, ownOnly: boolean) {
  const { id, threadId, messageId } = c.req.param() as Record<string, string>
  await requireProject(c, id, ownOnly ? 'read' : 'write')
  const m = await ownMessage(c, id, messageId, threadId)
  if (ownOnly && m.user_id !== c.var.user.id) throw new ApiError(403)
  await c.env.DB.prepare('DELETE FROM chat_messages WHERE id = ?').bind(messageId).run()
  await emitToRoom(c.env, id, 'delete-message', threadId, messageId)
  return c.body(null, 204)
}
chatApp.delete('/project/:id{[0-9a-f]+}/thread/:threadId/messages/:messageId', c => deleteThreadMessage(c, false))
chatApp.delete('/project/:id{[0-9a-f]+}/thread/:threadId/own-messages/:messageId', c => deleteThreadMessage(c, true))

chatApp.post('/project/:id{[0-9a-f]+}/doc/:docId/thread/:threadId/resolve', async c => {
  const { id, threadId } = c.req.param()
  await requireProject(c, id, 'review')
  await c.env.DB.prepare(
    `INSERT INTO comment_threads (project_id, thread_id, resolved_by, resolved_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(project_id, thread_id) DO UPDATE SET resolved_by = ?3, resolved_at = ?4`,
  )
    .bind(id, threadId, c.var.user.id, Date.now())
    .run()
  await emitToRoom(c.env, id, 'resolve-thread', threadId, personalInfo(c.var.user))
  return c.body(null, 204)
})

chatApp.post('/project/:id{[0-9a-f]+}/doc/:docId/thread/:threadId/reopen', async c => {
  const { id, threadId } = c.req.param()
  await requireProject(c, id, 'review')
  await c.env.DB.prepare('UPDATE comment_threads SET resolved_by = NULL, resolved_at = NULL WHERE project_id = ? AND thread_id = ?').bind(id, threadId).run()
  await emitToRoom(c.env, id, 'reopen-thread', threadId)
  return c.body(null, 204)
})

chatApp.delete('/project/:id{[0-9a-f]+}/doc/:docId/thread/:threadId', async c => {
  const { id, docId, threadId } = c.req.param()
  await requireProject(c, id, 'write')
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM chat_messages WHERE project_id = ? AND thread_id = ?').bind(id, threadId),
    c.env.DB.prepare('DELETE FROM comment_threads WHERE project_id = ? AND thread_id = ?').bind(id, threadId),
  ])
  const stub = await projectDO(c.env, id)
  await stub.emitToRoom('delete-thread', threadId)
  await stub.deleteComment(docId, threadId, c.var.user.id)
  return c.body(null, 204)
})

// ---------- track changes ----------
chatApp.post('/project/:id{[0-9a-f]+}/track_changes', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'write')
  const b = await jsonBody(c)
  let state: boolean | Record<string, boolean>
  if (typeof b.on === 'boolean') state = b.on
  else if (b.on_for && typeof b.on_for === 'object') {
    state = {}
    for (const [k, v] of Object.entries(b.on_for)) if (isHexId(k) && v) state[k] = true
    if (b.on_for_guests) state.__guests__ = true
  } else throw new ApiError(400)
  await c.env.DB.prepare('UPDATE projects SET track_changes_json = ? WHERE id = ?').bind(JSON.stringify(state), id).run()
  await emitToRoom(c.env, id, 'toggle-track-changes', state)
  return c.body(null, 204)
})

chatApp.post('/project/:id{[0-9a-f]+}/doc/:docId/changes/accept', async c => {
  const { id, docId } = c.req.param()
  await requireProject(c, id, 'write')
  const ids = (await jsonBody(c)).change_ids
  if (!Array.isArray(ids)) throw new ApiError(400)
  const stub = await projectDO(c.env, id)
  // upstream emits before the doc-updater accept
  await stub.emitToRoom('accept-changes', docId, ids)
  await stub.acceptChanges(docId, ids)
  return c.body(null, 204)
})

chatApp.post('/project/:id{[0-9a-f]+}/doc/:docId/changes/reject', async c => {
  const { id, docId } = c.req.param()
  await requireProject(c, id, 'write')
  const ids = (await jsonBody(c)).change_ids
  if (!Array.isArray(ids)) throw new ApiError(400)
  await (await projectDO(c.env, id)).rejectChanges(docId, ids, c.var.user.id)
  return c.body(null, 204)
})

chatApp.get('/project/:id{[0-9a-f]+}/ranges', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  return c.json(await (await projectDO(c.env, id)).getRanges())
})

chatApp.get('/project/:id{[0-9a-f]+}/changes/users', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const ranges = await (await projectDO(c.env, id)).getRanges()
  const ids = new Set<string>()
  for (const d of ranges) for (const ch of (d.ranges.changes ?? []) as any[]) if (ch?.metadata?.user_id) ids.add(String(ch.metadata.user_id))
  const users = await getUsersByIds(c.env.DB, ids)
  return c.json([...users.values()].map(personalInfo))
})
