/** D1 access for git-sync (tables from migrations/0300_gitsync.sql). */
import type { Env } from '../contracts'
import { decryptToken, encryptToken } from './crypto'

export type Schedule = 'off' | 'hourly' | 'daily'
export type PushStatus = 'idle' | 'pushing' | 'ok' | 'pending' | 'rate_limited' | 'error'

export const SCHEDULES: Schedule[] = ['off', 'hourly', 'daily']
export const isSchedule = (s: unknown): s is Schedule => SCHEDULES.includes(s as Schedule)
export const scheduleMs = (s: Schedule) => (s === 'hourly' ? 3_600_000 : s === 'daily' ? 86_400_000 : null)
export const nextRun = (s: Schedule, from = Date.now()) => {
  const ms = scheduleMs(s)
  return ms == null ? null : from + ms
}

export interface LinkRow {
  project_id: string
  user_id: string
  repo_full_name: string
  branch: string
  schedule: Schedule
  next_run_at: number | null
  status: PushStatus
  last_error: string | null
  last_commit_sha: string | null
  last_tree_sha: string | null
  local_tree_sha: string | null
  last_pushed_at: number | null
  last_attempt_at: number | null
  progress_json: string | null
  created_at: number
  updated_at: number
}

export interface BackupRow {
  user_id: string
  repo_full_name: string
  branch: string
  schedule: Schedule
  next_run_at: number | null
  status: PushStatus
  last_error: string | null
  last_commit_sha: string | null
  last_tree_sha: string | null
  last_pushed_at: number | null
  last_attempt_at: number | null
  progress_json: string | null
  created_at: number
  updated_at: number
}

// ---------- token ----------
export async function saveToken(env: Env, userId: string, token: string, login: string, expiresAt: number | null) {
  const enc = await encryptToken(env.GITHUB_TOKEN_KEY, userId, token)
  const now = Date.now()
  await env.DB.prepare(
    `INSERT INTO gitsync_tokens (user_id, token_enc, login, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET token_enc = excluded.token_enc, login = excluded.login, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
  )
    .bind(userId, enc, login, expiresAt, now, now)
    .run()
}

export async function tokenInfo(env: Env, userId: string) {
  return env.DB.prepare('SELECT login, expires_at, updated_at FROM gitsync_tokens WHERE user_id = ?')
    .bind(userId)
    .first<{ login: string; expires_at: number | null; updated_at: number }>()
}

/** Decrypted token or null when none is stored. */
export async function loadToken(env: Env, userId: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT token_enc FROM gitsync_tokens WHERE user_id = ?').bind(userId).first<{ token_enc: string }>()
  if (!row) return null
  return decryptToken(env.GITHUB_TOKEN_KEY, userId, row.token_enc)
}

export async function deleteToken(env: Env, userId: string) {
  await env.DB.prepare('DELETE FROM gitsync_tokens WHERE user_id = ?').bind(userId).run()
}

// ---------- project links ----------
export const getLink = (env: Env, projectId: string) =>
  env.DB.prepare('SELECT * FROM gitsync_links WHERE project_id = ?').bind(projectId).first<LinkRow>()

export async function upsertLink(env: Env, l: { projectId: string; userId: string; repo: string; branch: string; schedule: Schedule }) {
  const now = Date.now()
  await env.DB.prepare(
    `INSERT INTO gitsync_links (project_id, user_id, repo_full_name, branch, schedule, next_run_at, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'idle', ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET user_id = excluded.user_id, repo_full_name = excluded.repo_full_name, branch = excluded.branch,
       schedule = excluded.schedule, next_run_at = excluded.next_run_at, status = 'idle', last_error = NULL, last_commit_sha = NULL,
       last_tree_sha = NULL, local_tree_sha = NULL, progress_json = NULL, updated_at = excluded.updated_at`,
  )
    .bind(l.projectId, l.userId, l.repo, l.branch, l.schedule, nextRun(l.schedule, now), now, now)
    .run()
}

export async function setLinkSchedule(env: Env, projectId: string, schedule: Schedule) {
  await env.DB.prepare('UPDATE gitsync_links SET schedule = ?, next_run_at = ?, updated_at = ? WHERE project_id = ?')
    .bind(schedule, nextRun(schedule), Date.now(), projectId)
    .run()
}

export async function deleteLink(env: Env, projectId: string) {
  await env.DB.prepare('DELETE FROM gitsync_links WHERE project_id = ?').bind(projectId).run()
}

type StatusPatch = Partial<Pick<LinkRow, 'status' | 'last_error' | 'last_commit_sha' | 'last_tree_sha' | 'local_tree_sha' | 'last_pushed_at' | 'last_attempt_at' | 'progress_json' | 'next_run_at'>>

function patchSql(p: StatusPatch) {
  const keys = Object.keys(p) as Array<keyof StatusPatch>
  return { set: keys.map(k => `${k} = ?`).concat('updated_at = ?').join(', '), values: [...keys.map(k => p[k] ?? null), Date.now()] }
}

export async function patchLink(env: Env, projectId: string, p: StatusPatch) {
  const { set, values } = patchSql(p)
  await env.DB.prepare(`UPDATE gitsync_links SET ${set} WHERE project_id = ?`).bind(...values, projectId).run()
}

export async function linksForUser(env: Env, userId: string) {
  return (await env.DB.prepare('SELECT * FROM gitsync_links WHERE user_id = ?').bind(userId).all<LinkRow>()).results
}

// ---------- backup ----------
export const getBackup = (env: Env, userId: string) =>
  env.DB.prepare('SELECT * FROM gitsync_backups WHERE user_id = ?').bind(userId).first<BackupRow>()

export async function upsertBackup(env: Env, b: { userId: string; repo: string; branch: string; schedule: Schedule }) {
  const now = Date.now()
  await env.DB.prepare(
    `INSERT INTO gitsync_backups (user_id, repo_full_name, branch, schedule, next_run_at, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'idle', ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       status = CASE WHEN gitsync_backups.repo_full_name = excluded.repo_full_name AND gitsync_backups.branch = excluded.branch THEN gitsync_backups.status ELSE 'idle' END,
       last_commit_sha = CASE WHEN gitsync_backups.repo_full_name = excluded.repo_full_name AND gitsync_backups.branch = excluded.branch THEN gitsync_backups.last_commit_sha ELSE NULL END,
       repo_full_name = excluded.repo_full_name, branch = excluded.branch,
       schedule = excluded.schedule, next_run_at = excluded.next_run_at, updated_at = excluded.updated_at`,
  )
    .bind(b.userId, b.repo, b.branch, b.schedule, nextRun(b.schedule, now), now, now)
    .run()
}

export async function patchBackup(env: Env, userId: string, p: StatusPatch) {
  const { local_tree_sha: _ignored, ...rest } = p
  const { set, values } = patchSql(rest)
  await env.DB.prepare(`UPDATE gitsync_backups SET ${set} WHERE user_id = ?`).bind(...values, userId).run()
}

export async function deleteBackup(env: Env, userId: string) {
  await env.DB.prepare('DELETE FROM gitsync_backups WHERE user_id = ?').bind(userId).run()
}

/** Projects included in the backup: everything the user owns that isn't deleted (archived/trashed included). */
export async function ownedProjects(env: Env, userId: string) {
  return (
    await env.DB.prepare('SELECT id, name, created, last_updated, version FROM projects WHERE owner_id = ? AND deleted_at IS NULL ORDER BY created')
      .bind(userId)
      .all<{ id: string; name: string; created: number; last_updated: number; version: number }>()
  ).results
}

/** Earliest scheduled run for this user (project links + backup). */
export async function nextScheduledAt(env: Env, userId: string): Promise<number | null> {
  const r = await env.DB.prepare(
    `SELECT MIN(t) AS t FROM (
       SELECT next_run_at AS t FROM gitsync_links WHERE user_id = ?1 AND schedule != 'off' AND next_run_at IS NOT NULL
       UNION ALL SELECT next_run_at AS t FROM gitsync_backups WHERE user_id = ?1 AND schedule != 'off' AND next_run_at IS NOT NULL)`,
  )
    .bind(userId)
    .first<{ t: number | null }>()
  return r?.t ?? null
}
