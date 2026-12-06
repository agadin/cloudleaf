// Cloudleaf encrypted backups (.clbak → GitHub): API client + shared helpers.
// Server: worker/src/backup/routes.ts (all routes under /api/cloudleaf/backup).
import { useCallback, useEffect, useRef, useState } from 'react'
import { getJSON, postJSON, deleteJSON } from '@/infrastructure/fetch-json'
import getMeta from '@/utils/meta'

export const API = '/api/cloudleaf/backup'

export type Schedule = 'off' | 'daily' | 'weekly'
export type KeyMode = 'stored' | 'passphrase'
export type RunStatus = 'queued' | 'building' | 'uploading' | 'committing' | 'ok' | 'error'

export type BackupConfig = {
  repo: string
  branch: string
  schedule: Schedule
  retention: number
  keyMode: KeyMode
  keyFingerprint: string
  keyConfirmed: boolean
  keyCreatedAt: number
  includeHistory: boolean
  nextRunAt: number | null
}

export type RunInfo = {
  id: string
  status: RunStatus
  trigger: 'manual' | 'schedule'
  startedAt: number
  finishedAt: number | null
  size: number | null
  plainSize: number | null
  parts: number | null
  partsDone: number
  projects: number | null
  progress: number
  phaseText: string | null
  error: string | null
  manifestPath: string | null
  commitSha: string | null
  keyFingerprint: string | null
}

export type RestoreInfo = {
  id: string
  status: 'queued' | 'fetching' | 'decrypting' | 'importing' | 'ok' | 'error'
  progress: number
  phaseText: string | null
  error: string | null
  startedAt: number
  finishedAt: number | null
  projects: Array<{ id: string; name: string }>
}

export type BackupStatus = {
  github: { linked: boolean; login: string | null }
  configured: boolean
  config: BackupConfig | null
  lastSuccess: RunInfo | null
  current: RunInfo | null
  restore: RestoreInfo | null
}

export type RemoteBackup = {
  manifestPath: string
  createdAt: number
  size: number
  parts: number
  keyMode: KeyMode
  keyFingerprint: string
  projects: number
}

export const isRunning = (r?: RunInfo | null) => !!r && !['ok', 'error'].includes(r.status)

export function errorText(err: any): string {
  return err?.data?.message || err?.message || 'Something went wrong. Please try again.'
}

export function formatBytes(n?: number | null) {
  if (n == null) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

export function timeAgo(t?: number | null) {
  if (!t) return 'never'
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

export const getStatus = () => getJSON<BackupStatus>(`${API}/status`)
export const listRepos = () =>
  getJSON<{ repos: Array<{ fullName: string; defaultBranch: string; private: boolean }>; canCreate: boolean | null }>(`${API}/repos`)
export const setup = (body: {
  repo?: string
  createRepo?: string
  branch?: string
  keyMode: KeyMode
  passphrase?: string
  schedule: Schedule
  retention?: number
}) => postJSON<{ recoveryKey: string | null; fingerprint: string; repo: string }>(`${API}/setup`, { body })
export const confirmKey = (fingerprint: string) => postJSON(`${API}/confirm-key`, { body: { fingerprint } })
export const saveSettings = (body: Partial<{ repo: string; branch: string; schedule: Schedule; retention: number; includeHistory: boolean }>) =>
  postJSON(`${API}/settings`, { body })
export const rotateKey = (body: { keyMode: KeyMode; passphrase?: string }) =>
  postJSON<{ recoveryKey: string | null; fingerprint: string }>(`${API}/rotate-key`, { body })
export const runBackup = (passphrase?: string) => postJSON<{ run: RunInfo }>(`${API}/run`, { body: passphrase ? { passphrase } : {} })
export const listRuns = () => getJSON<{ runs: RunInfo[] }>(`${API}/runs`)
export const listRemote = () => getJSON<{ backups: RemoteBackup[] }>(`${API}/remote`)
export const disableBackups = () => deleteJSON(`${API}`)
export const restoreStatus = (id: string) => getJSON<{ restore: RestoreInfo }>(`${API}/restore/${id}`)
export const startRestore = (body: {
  upload?: string
  manifestPath?: string
  key?: string
  passphrase?: string
  useStoredKey?: boolean
}) => postJSON<{ restore: RestoreInfo }>(`${API}/restore`, { body })

/** Chunked upload of a .clbak file (or the parts of one, joined as a Blob) into server staging (R2 multipart). Returns the upload id. */
export async function uploadClbak(file: Blob, onProgress: (fraction: number) => void): Promise<string> {
  const init = await postJSON<{ uploadId: string; partSize: number }>(`${API}/restore/upload`, { body: { size: file.size } })
  const parts = Math.max(1, Math.ceil(file.size / init.partSize))
  for (let i = 0; i < parts; i++) {
    const blob = file.slice(i * init.partSize, Math.min(file.size, (i + 1) * init.partSize))
    const res = await fetch(`${API}/restore/upload/${init.uploadId}/${i + 1}`, {
      method: 'PUT',
      headers: { 'X-Csrf-Token': getMeta('ol-csrfToken'), 'Content-Type': 'application/octet-stream' },
      body: blob,
    })
    if (!res.ok) {
      let msg = `Upload failed (${res.status})`
      try {
        msg = ((await res.json()) as any).message ?? msg
      } catch {}
      throw new Error(msg)
    }
    onProgress((i + 1) / parts)
  }
  await postJSON(`${API}/restore/upload/${init.uploadId}/complete`, { body: {} })
  return init.uploadId
}

/** Recovery kit: plain-text file generated in the browser (the key never comes back from the server). */
export function downloadRecoveryKit(key: string, fingerprint: string, repo: string) {
  const text = [
    'CLOUDLEAF BACKUP RECOVERY KIT',
    '=============================',
    '',
    `Created:        ${new Date().toISOString()}`,
    `Backup repo:    https://github.com/${repo}`,
    `Key fingerprint: ${fingerprint}`,
    '',
    'RECOVERY KEY (keep secret — anyone with this key and your backup repo can read your projects):',
    '',
    `    ${key}`,
    '',
    'Restore inside Cloudleaf: Settings → Backups → Restore, pick a backup and paste the key.',
    '',
    'Restore without Cloudleaf (Node.js 18+, no dependencies):',
    '  1. Download all parts of a backup (backups/YYYY/MM/cloudleaf-<time>.clbak.part001, part002, …)',
    '     and its .manifest.json into one folder.',
    '  2. node clbak-decrypt.mjs --key <RECOVERY KEY> --out backup.zip cloudleaf-<time>.manifest.json',
    '     (clbak-decrypt.mjs is in the Cloudleaf repository under tools/)',
    '  3. Unzip backup.zip: projects/<id>-<name>/files/… holds every project.',
    '',
  ].join('\n')
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
  a.download = `cloudleaf-recovery-kit-${fingerprint.replace(/[^0-9a-f]/gi, '').slice(0, 8)}.txt`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

/** Polls backup status: every 2 s while a backup/restore is running, every 60 s otherwise. */
export function useBackupStatus() {
  const [status, setStatus] = useState<BackupStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const latest = useRef<BackupStatus | null>(null)
  const lastFetch = useRef(0)
  const alive = useRef(true)

  const refresh = useCallback(async () => {
    lastFetch.current = Date.now()
    try {
      const s = await getStatus()
      latest.current = s
      if (alive.current) {
        setStatus(s)
        setError(null)
      }
      return s
    } catch (e) {
      if (alive.current) setError(errorText(e))
      return null
    }
  }, [])

  useEffect(() => {
    alive.current = true
    refresh()
    const id = window.setInterval(() => {
      const s = latest.current
      const busy = isRunning(s?.current) || (!!s?.restore && !['ok', 'error'].includes(s.restore.status))
      if (busy || Date.now() - lastFetch.current > 60000) refresh()
    }, 2000)
    return () => {
      alive.current = false
      window.clearInterval(id)
    }
  }, [refresh])

  return { status, error, refresh }
}
