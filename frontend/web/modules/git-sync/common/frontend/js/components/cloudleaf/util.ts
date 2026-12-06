// Cloudleaf git-sync helpers (see frontend/PATCHES.md, gitsync).
export type Schedule = 'off' | 'hourly' | 'daily'

export type PushStatus = {
  repoFullName?: string
  branch?: string
  schedule?: Schedule
  nextRunAt?: number | null
  status?: 'idle' | 'pushing' | 'ok' | 'pending' | 'rate_limited' | 'error'
  lastError?: string | null
  lastCommitSha?: string | null
  lastPushedAt?: number | null
  lastAttemptAt?: number | null
  progress?: { uploaded: number; remaining: number; retryAt?: number } | null
  remoteError?: string | null
  result?: { status: string; message?: string; noop?: boolean } | null
}

export function errorText(err: any): string {
  return err?.data?.message || err?.message || 'Something went wrong. Please try again.'
}

export const formatTime = (t?: number | null) => (t ? new Date(t).toLocaleString() : 'never')

export const SCHEDULE_LABELS: Record<Schedule, string> = {
  off: 'Off (push manually)',
  hourly: 'Every hour',
  daily: 'Every day',
}

export function statusLabel(s: PushStatus): { type: 'success' | 'info' | 'warning' | 'error'; text: string } | null {
  switch (s.status) {
    case 'ok':
      return { type: 'success', text: `Last push: ${formatTime(s.lastPushedAt ?? s.lastAttemptAt)}${s.lastError ? ` (${s.lastError})` : ''}` }
    case 'pushing':
      return { type: 'info', text: 'Push in progress…' }
    case 'pending':
      return {
        type: 'info',
        text: s.progress
          ? `Large push in progress: ${s.progress.uploaded} files uploaded, ${s.progress.remaining} remaining. Continues automatically.`
          : 'Push continues automatically.',
      }
    case 'rate_limited':
      return { type: 'warning', text: s.lastError || 'GitHub rate limit reached; retrying automatically.' }
    case 'error':
      return { type: 'error', text: `Last push failed: ${s.lastError || 'unknown error'}` }
    default:
      return null
  }
}
