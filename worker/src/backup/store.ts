/** D1 access for backups (tables from migrations/0800_backups.sql). */
import type { Env } from '../contracts'

export type Schedule = 'off' | 'daily' | 'weekly'
export const SCHEDULES: Schedule[] = ['off', 'daily', 'weekly']
export const isSchedule = (s: unknown): s is Schedule => SCHEDULES.includes(s as Schedule)
export const scheduleMs = (s: Schedule) => (s === 'daily' ? 86_400_000 : s === 'weekly' ? 7 * 86_400_000 : null)
export const nextRun = (s: Schedule, from: number) => {
  const ms = scheduleMs(s)
  return ms == null ? null : from + ms
}

export type KeyMode = 'stored' | 'passphrase'
export type RunStatus = 'queued' | 'building' | 'uploading' | 'committing' | 'ok' | 'error'
export type RestoreStatus = 'uploading' | 'uploaded' | 'queued' | 'fetching' | 'decrypting' | 'importing' | 'ok' | 'error'

export interface ConfigRow {
  user_id: string
  repo_full_name: string
  branch: string
  schedule: Schedule
  retention: number
  include_history: number
  key_mode: KeyMode
  key_enc: string | null
  key_fingerprint: string
  kdf_salt: string | null
  kdf_iterations: number | null
  key_created_at: number
  key_confirmed_at: number | null
  next_run_at: number | null
  created_at: number
  updated_at: number
}

export interface PartInfo {
  name: string
  offset: number
  size: number
  sha256: string
  gitSha?: string
}

export interface RunRow {
  id: string
  user_id: string
  trigger: 'manual' | 'schedule'
  status: RunStatus
  progress: number
  phase_text: string | null
  repo_full_name: string | null
  branch: string | null
  key_fingerprint: string | null
  key_mode: KeyMode | null
  plain_size: number | null
  size: number | null
  sha256: string | null
  parts_json: string | null
  parts_done: number
  project_count: number | null
  manifest_path: string | null
  commit_sha: string | null
  error: string | null
  started_at: number
  finished_at: number | null
}

export interface RestoreRow {
  id: string
  user_id: string
  source: 'upload' | 'repo'
  source_ref: string | null
  status: RestoreStatus
  progress: number
  phase_text: string | null
  upload_id: string | null
  upload_parts_json: string | null
  upload_size: number | null
  keep_names: number
  state_json: string | null
  error: string | null
  started_at: number
  finished_at: number | null
}

// ---------- config ----------
export const getConfig = (env: Env, userId: string) => env.DB.prepare('SELECT * FROM backup_config WHERE user_id = ?').bind(userId).first<ConfigRow>()

export async function putConfig(env: Env, c: Omit<ConfigRow, 'created_at' | 'updated_at'>) {
  const now = Date.now()
  await env.DB.prepare(
    `INSERT INTO backup_config (user_id, repo_full_name, branch, schedule, retention, include_history, key_mode, key_enc, key_fingerprint, kdf_salt,
       kdf_iterations, key_created_at, key_confirmed_at, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET repo_full_name = excluded.repo_full_name, branch = excluded.branch, schedule = excluded.schedule,
       retention = excluded.retention, include_history = excluded.include_history, key_mode = excluded.key_mode, key_enc = excluded.key_enc,
       key_fingerprint = excluded.key_fingerprint, kdf_salt = excluded.kdf_salt, kdf_iterations = excluded.kdf_iterations,
       key_created_at = excluded.key_created_at, key_confirmed_at = excluded.key_confirmed_at, next_run_at = excluded.next_run_at,
       updated_at = excluded.updated_at`,
  )
    .bind(
      c.user_id,
      c.repo_full_name,
      c.branch,
      c.schedule,
      c.retention,
      c.include_history,
      c.key_mode,
      c.key_enc,
      c.key_fingerprint,
      c.kdf_salt,
      c.kdf_iterations,
      c.key_created_at,
      c.key_confirmed_at,
      c.next_run_at,
      now,
      now,
    )
    .run()
}

type ConfigPatch = Partial<Omit<ConfigRow, 'user_id' | 'created_at' | 'updated_at'>>
export async function patchConfig(env: Env, userId: string, p: ConfigPatch) {
  const keys = Object.keys(p) as Array<keyof ConfigPatch>
  if (!keys.length) return
  await env.DB.prepare(`UPDATE backup_config SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE user_id = ?`)
    .bind(...keys.map(k => p[k] ?? null), Date.now(), userId)
    .run()
}

export const deleteConfig = (env: Env, userId: string) => env.DB.prepare('DELETE FROM backup_config WHERE user_id = ?').bind(userId).run()

// ---------- runs ----------
export const getRun = (env: Env, id: string) => env.DB.prepare('SELECT * FROM backup_runs WHERE id = ?').bind(id).first<RunRow>()

export async function insertRun(env: Env, r: Pick<RunRow, 'id' | 'user_id' | 'trigger' | 'repo_full_name' | 'branch' | 'key_fingerprint' | 'key_mode' | 'started_at'>) {
  await env.DB.prepare(
    `INSERT INTO backup_runs (id, user_id, trigger, status, progress, phase_text, repo_full_name, branch, key_fingerprint, key_mode, started_at)
     VALUES (?, ?, ?, 'queued', 0, 'Waiting to start…', ?, ?, ?, ?, ?)`,
  )
    .bind(r.id, r.user_id, r.trigger, r.repo_full_name, r.branch, r.key_fingerprint, r.key_mode, r.started_at)
    .run()
}

type RunPatch = Partial<Omit<RunRow, 'id' | 'user_id' | 'started_at'>>
export async function patchRun(env: Env, id: string, p: RunPatch) {
  const keys = Object.keys(p) as Array<keyof RunPatch>
  if (!keys.length) return
  await env.DB.prepare(`UPDATE backup_runs SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`)
    .bind(...keys.map(k => p[k] ?? null), id)
    .run()
}

export async function listRuns(env: Env, userId: string, limit = 30) {
  return (await env.DB.prepare('SELECT * FROM backup_runs WHERE user_id = ? ORDER BY started_at DESC LIMIT ?').bind(userId, limit).all<RunRow>()).results
}
export const latestRun = (env: Env, userId: string) =>
  env.DB.prepare('SELECT * FROM backup_runs WHERE user_id = ? ORDER BY started_at DESC LIMIT 1').bind(userId).first<RunRow>()
export const lastSuccessfulRun = (env: Env, userId: string) =>
  env.DB.prepare("SELECT * FROM backup_runs WHERE user_id = ? AND status = 'ok' ORDER BY started_at DESC LIMIT 1").bind(userId).first<RunRow>()
export const activeRun = (env: Env, userId: string) =>
  env.DB.prepare("SELECT * FROM backup_runs WHERE user_id = ? AND status NOT IN ('ok', 'error') ORDER BY started_at DESC LIMIT 1").bind(userId).first<RunRow>()

// ---------- restores ----------
export const getRestore = (env: Env, id: string) => env.DB.prepare('SELECT * FROM backup_restores WHERE id = ?').bind(id).first<RestoreRow>()
export const latestRestore = (env: Env, userId: string) =>
  env.DB.prepare("SELECT * FROM backup_restores WHERE user_id = ? AND status NOT IN ('uploading', 'uploaded') ORDER BY started_at DESC LIMIT 1").bind(userId).first<RestoreRow>()

export async function insertRestore(env: Env, r: Pick<RestoreRow, 'id' | 'user_id' | 'source' | 'source_ref' | 'status' | 'upload_id' | 'upload_size'>) {
  await env.DB.prepare(
    `INSERT INTO backup_restores (id, user_id, source, source_ref, status, progress, upload_id, upload_parts_json, upload_size, started_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, '[]', ?, ?)`,
  )
    .bind(r.id, r.user_id, r.source, r.source_ref, r.status, r.upload_id, r.upload_size, Date.now())
    .run()
}

type RestorePatch = Partial<Omit<RestoreRow, 'id' | 'user_id'>>
export async function patchRestore(env: Env, id: string, p: RestorePatch) {
  const keys = Object.keys(p) as Array<keyof RestorePatch>
  if (!keys.length) return
  await env.DB.prepare(`UPDATE backup_restores SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`)
    .bind(...keys.map(k => p[k] ?? null), id)
    .run()
}

// ---------- views ----------
export function runView(r: RunRow | null) {
  if (!r) return null
  const parts = r.parts_json ? (JSON.parse(r.parts_json) as PartInfo[]) : null
  return {
    id: r.id,
    status: r.status,
    trigger: r.trigger,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    size: r.size,
    plainSize: r.plain_size,
    parts: parts ? parts.length : null,
    partsDone: r.parts_done,
    projects: r.project_count,
    progress: r.progress,
    phaseText: r.phase_text,
    error: r.error,
    manifestPath: r.manifest_path,
    commitSha: r.commit_sha,
    keyFingerprint: r.key_fingerprint,
  }
}

export function restoreView(r: RestoreRow | null) {
  if (!r) return null
  const st = r.state_json ? (JSON.parse(r.state_json) as { done?: Array<{ new: string; name: string }> }) : {}
  return {
    id: r.id,
    status: r.status,
    progress: r.progress,
    phaseText: r.phase_text,
    error: r.error,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    projects: (st.done ?? []).map(d => ({ id: d.new, name: d.name })),
  }
}

export function configView(c: ConfigRow | null) {
  if (!c) return null
  return {
    repo: c.repo_full_name,
    branch: c.branch,
    schedule: c.schedule,
    retention: c.retention,
    keyMode: c.key_mode,
    keyFingerprint: c.key_fingerprint,
    keyConfirmed: c.key_mode === 'passphrase' || c.key_confirmed_at != null,
    keyCreatedAt: c.key_created_at,
    includeHistory: !!c.include_history,
    nextRunAt: c.next_run_at,
  }
}
