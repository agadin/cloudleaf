/**
 * History labels: project-history LabelsManager.js (storage + _formatLabel) and web HistoryController
 * (_enrichLabels / _displayNameForUser). Stored in D1 `history_labels` (migration 0200).
 */
import type { Env, ObjectId } from '../contracts'
import { getUsersByIds } from '../api/db'
import { newObjectId } from '../lib/ids'

/** LabelsManager._formatLabel */
export interface Label {
  id: string
  comment: string
  version: number
  user_id?: string
  created_at: string
}
export type EnrichedLabel = Label & { user_display_name: string }

interface LabelRow {
  id: string
  project_id: string
  comment: string
  version: number
  user_id: string | null
  created_at: number
}

const format = (r: LabelRow): Label => {
  const label: Label = { id: r.id, comment: r.comment, version: r.version, created_at: new Date(r.created_at).toISOString() }
  if (r.user_id) label.user_id = r.user_id
  return label
}

export async function getLabels(env: Env, projectId: ObjectId): Promise<Label[]> {
  const rs = await env.DB.prepare('SELECT * FROM history_labels WHERE project_id = ? ORDER BY created_at, rowid').bind(projectId).all<LabelRow>()
  return rs.results.map(format)
}

export async function createLabel(env: Env, projectId: ObjectId, userId: ObjectId | null, version: number, comment: string): Promise<Label> {
  const row: LabelRow = { id: newObjectId(), project_id: projectId, comment, version, user_id: userId, created_at: Date.now() }
  await env.DB.prepare('INSERT INTO history_labels (id, project_id, comment, version, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(row.id, row.project_id, row.comment, row.version, row.user_id, row.created_at)
    .run()
  return format(row)
}

/** Owner deletes any label; others only their own (HistoryController.deleteLabel). */
export async function deleteLabel(env: Env, projectId: ObjectId, labelId: string, userId: ObjectId | null) {
  if (userId == null) {
    await env.DB.prepare('DELETE FROM history_labels WHERE id = ? AND project_id = ?').bind(labelId, projectId).run()
  } else {
    await env.DB.prepare('DELETE FROM history_labels WHERE id = ? AND project_id = ? AND user_id = ?').bind(labelId, projectId, userId).run()
  }
}

export async function deleteProjectLabels(env: Env, projectId: ObjectId) {
  await env.DB.prepare('DELETE FROM history_labels WHERE project_id = ?').bind(projectId).run()
}

/** HistoryController._displayNameForUser */
export function displayNameForUser(user: { first_name?: string | null; last_name?: string | null; email: string } | null | undefined): string {
  if (user == null) return 'Anonymous'
  let name = [user.first_name, user.last_name].filter(n => n != null).join(' ').trim()
  if (name === '') name = user.email.split('@')[0]!
  if (!name) return '?'
  return name
}

export async function enrichLabels(env: Env, labels: Label[]): Promise<EnrichedLabel[]> {
  if (!labels.length) return []
  const ids = new Set(labels.map(l => l.user_id).filter((x): x is string => !!x))
  const users = ids.size ? await getUsersByIds(env.DB, ids) : new Map()
  return labels.map(l => ({ ...l, user_display_name: displayNameForUser(l.user_id ? users.get(l.user_id) : null) }))
}
