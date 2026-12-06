/** GitHub (git-sync module widget + per-project link overview) and Backups (cloudleaf-backup's BackupSettings). */
import { lazy, Suspense, useCallback, useEffect, useState, type ComponentType } from 'react'
import { getJSON, postJSON } from '@/infrastructure/fetch-json'
import OLButton from '@/shared/components/ol/ol-button'
import OLBadge from '@/shared/components/ol/ol-badge'
import { GitHubSyncWidget } from '@modules/git-sync/github/frontend/js/components/github-sync-widget'
import { BlockRow } from '../controls'

export function GitHubAccountSetting() {
  return (
    <BlockRow id="githubAccount" label="GitHub account" description="Link a fine-grained personal access token to push projects to GitHub repositories.">
      <div className="cl-settings-embed settings-widgets-container">
        <GitHubSyncWidget />
      </div>
    </BlockRow>
  )
}

type Link = {
  projectId: string
  projectName: string
  repo: string
  branch: string
  schedule: 'off' | 'hourly' | 'daily'
  status: string
  lastError: string | null
  lastPushedAt: string | null
}

const STATUS_BG: Record<string, 'success' | 'danger' | 'warning' | 'info' | 'light'> = {
  ok: 'success',
  idle: 'light',
  pushing: 'info',
  pending: 'info',
  rate_limited: 'warning',
  error: 'danger',
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'never')

export function GitHubProjectsSetting() {
  const [links, setLinks] = useState<Link[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const load = useCallback(() => {
    getJSON<{ links: Link[] }>('/api/cloudleaf/settings/github-links')
      .then(r => setLinks(r.links))
      .catch(() => setError('Could not load linked projects.'))
  }, [])
  useEffect(() => load(), [load])

  const push = (id: string) => {
    setBusy(id)
    postJSON(`/project/${id}/github-sync/merge`, { body: { message: 'Update from Cloudleaf' } })
      .catch(err => setError(err?.data?.message || 'Push failed.'))
      .finally(() => {
        setBusy(null)
        load()
      })
  }

  return (
    <BlockRow
      id="githubProjects"
      label="Linked projects"
      description="Projects pushed to a GitHub repository. Link a project from the editor: Menu → Integrations → GitHub."
      actions={
        <OLButton size="sm" variant="secondary" onClick={load}>
          Refresh
        </OLButton>
      }
    >
      {error && <div className="text-danger small mb-2">{error}</div>}
      {links === null ? (
        <div className="text-muted small">Loading…</div>
      ) : links.length === 0 ? (
        <div className="text-muted small">No project is linked to GitHub yet.</div>
      ) : (
        <table className="table table-sm cl-settings-table">
          <thead>
            <tr>
              <th scope="col">Project</th>
              <th scope="col">Repository</th>
              <th scope="col">Schedule</th>
              <th scope="col">Last push</th>
              <th scope="col">Status</th>
              <th scope="col" />
            </tr>
          </thead>
          <tbody>
            {links.map(l => (
              <tr key={l.projectId}>
                <td>
                  <a href={`/project/${l.projectId}`}>{l.projectName}</a>
                </td>
                <td translate="no">
                  <a href={`https://github.com/${l.repo}/tree/${encodeURIComponent(l.branch)}`} target="_blank" rel="noopener noreferrer">
                    {l.repo}
                  </a>
                  <span className="text-muted"> · {l.branch}</span>
                </td>
                <td>{l.schedule === 'off' ? 'Manual' : l.schedule}</td>
                <td>{when(l.lastPushedAt)}</td>
                <td>
                  <OLBadge bg={STATUS_BG[l.status] ?? 'light'} text={(STATUS_BG[l.status] ?? 'light') === 'light' ? 'dark' : undefined} title={l.lastError ?? undefined}>
                    {l.status.replace('_', ' ')}
                  </OLBadge>
                </td>
                <td className="text-end">
                  <OLButton size="sm" variant="secondary" isLoading={busy === l.projectId} disabled={busy !== null} onClick={() => push(l.projectId)}>
                    Push now
                  </OLButton>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </BlockRow>
  )
}

// ---------------------------------------------------------------------------
// Backups: `features/cloudleaf-backup/backup-settings.tsx` (exports BackupSettings) is
// loaded through a lazy webpack context, so the build stays green if that feature is left out.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const backupContext: { keys(): string[]; (key: string): Promise<unknown> } = (require as any).context('../../../', true, /^\.\/cloudleaf-backup\/backup-settings\.tsx$/, 'lazy')

const LazyBackupSettings = lazy(async (): Promise<{ default: ComponentType }> => {
  const key = backupContext.keys()[0]
  if (!key) return { default: BackupsPlaceholder }
  const mod = (await backupContext(key)) as { BackupSettings?: ComponentType; default?: ComponentType }
  return { default: mod.BackupSettings ?? mod.default ?? BackupsPlaceholder }
})

function BackupsPlaceholder() {
  return <div className="text-muted small">Encrypted backups are not available in this build yet.</div>
}

export function BackupsSetting() {
  return (
    <BlockRow id="backups" label="Encrypted backups" description="All projects as an encrypted archive in your GitHub backup repository, on a schedule or on demand.">
      <div className="cl-settings-embed">
        <Suspense fallback={<div className="text-muted small">Loading…</div>}>
          <LazyBackupSettings />
        </Suspense>
      </div>
    </BlockRow>
  )
}
