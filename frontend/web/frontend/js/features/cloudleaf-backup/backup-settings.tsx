// Cloudleaf: full backup settings (embedded by the Settings view, category "Backups").
// Usage: import BackupSettings from '@/features/cloudleaf-backup/backup-settings'; <BackupSettings />
import { useEffect, useState } from 'react'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import OLFormGroup from '@/shared/components/ol/ol-form-group'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import OLFormSelect from '@/shared/components/ol/ol-form-select'
import OLFormCheckbox from '@/shared/components/ol/ol-form-checkbox'
import Notification from '@/shared/components/notification'
import {
  disableBackups,
  errorText,
  formatBytes,
  isRunning,
  listRemote,
  listRepos,
  listRuns,
  restoreStatus,
  runBackup,
  saveSettings,
  startRestore,
  timeAgo,
  uploadClbak,
  useBackupStatus,
  type BackupStatus,
  type RemoteBackup,
  type RestoreInfo,
  type RunInfo,
  type Schedule,
} from './api'
import { backupSummary } from './backup-button'
import { RotateKeyModal, SetupWizard } from './setup-wizard'

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="cloudleaf-backup-section mb-4">
      <h3 className="h5 mb-2">{title}</h3>
      {children}
    </section>
  )
}

function StatusSection({ status, refresh }: { status: BackupStatus; refresh: () => Promise<unknown> }) {
  const [pass, setPass] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const s = backupSummary(status)
  const cur = status.current
  const passMode = status.config?.keyMode === 'passphrase'
  const run = () => {
    setBusy(true)
    setError(null)
    runBackup(passMode ? pass : undefined)
      .then(() => {
        setPass('')
        return refresh()
      })
      .catch(e => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  return (
    <Section title="Status">
      <p className="mb-2">
        <b>{s.label}</b> — {s.detail}
      </p>
      {isRunning(cur) && (
        <div className="progress mb-2" role="progressbar" aria-valuenow={Math.round(cur!.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
          <div className="progress-bar" style={{ width: `${Math.round(cur!.progress * 100)}%` }} />
        </div>
      )}
      {status.config && !status.config.keyConfirmed && status.config.keyMode === 'stored' && (
        <Notification type="warning" content="You have not confirmed saving the recovery key. Rotate the key to see a new one." className="mb-2" />
      )}
      {error && <Notification type="error" content={error} className="mb-2" />}
      <div className="d-flex gap-2 align-items-end">
        {passMode && (
          <div>
            <OLFormLabel htmlFor="clbak-settings-pass">Passphrase</OLFormLabel>
            <OLFormControl id="clbak-settings-pass" type="password" value={pass} onChange={e => setPass(e.target.value)} />
          </div>
        )}
        <OLButton variant="primary" onClick={run} disabled={busy || isRunning(cur) || (passMode && !pass)} isLoading={busy}>
          Back up now
        </OLButton>
      </div>
      {status.config?.nextRunAt && status.config.schedule !== 'off' && (
        <p className="small text-muted mt-2">Next scheduled backup: {new Date(status.config.nextRunAt).toLocaleString()}</p>
      )}
    </Section>
  )
}

function ConfigSection({ status, refresh }: { status: BackupStatus; refresh: () => Promise<unknown> }) {
  const cfg = status.config!
  const [repos, setRepos] = useState<string[] | null>(null)
  const [repo, setRepo] = useState(cfg.repo)
  const [branch, setBranch] = useState(cfg.branch)
  const [schedule, setSchedule] = useState<Schedule>(cfg.schedule)
  const [retention, setRetention] = useState(String(cfg.retention))
  const [includeHistory, setIncludeHistory] = useState(cfg.includeHistory)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    listRepos()
      .then(r => setRepos(r.repos.map(x => x.fullName)))
      .catch(() => setRepos([]))
  }, [])
  const dirty =
    repo !== cfg.repo || branch !== cfg.branch || schedule !== cfg.schedule || retention !== String(cfg.retention) || includeHistory !== cfg.includeHistory
  const save = () => {
    setBusy(true)
    setError(null)
    setSaved(false)
    saveSettings({ repo, branch, schedule, retention: Number(retention), includeHistory })
      .then(() => {
        setSaved(true)
        return refresh()
      })
      .catch(e => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  const repoOptions = Array.from(new Set([cfg.repo, ...(repos ?? [])]))
  return (
    <Section title="Repository and schedule">
      {error && <Notification type="error" content={error} className="mb-2" />}
      <OLFormGroup>
        <OLFormLabel htmlFor="clbak-cfg-repo">GitHub repository</OLFormLabel>
        <OLFormSelect id="clbak-cfg-repo" value={repo} onChange={e => setRepo(e.target.value)}>
          {repoOptions.map(r => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </OLFormSelect>
      </OLFormGroup>
      <OLFormGroup>
        <OLFormLabel htmlFor="clbak-cfg-branch">Branch</OLFormLabel>
        <OLFormControl id="clbak-cfg-branch" value={branch} onChange={e => setBranch(e.target.value)} />
      </OLFormGroup>
      <OLFormGroup>
        <OLFormLabel htmlFor="clbak-cfg-schedule">Automatic backups</OLFormLabel>
        <OLFormSelect
          id="clbak-cfg-schedule"
          value={schedule}
          disabled={cfg.keyMode === 'passphrase'}
          onChange={e => setSchedule(e.target.value as Schedule)}
        >
          <option value="off">Off</option>
          <option value="daily">Every day</option>
          <option value="weekly">Every week</option>
        </OLFormSelect>
        {cfg.keyMode === 'passphrase' && <div className="small text-muted">Scheduled backups need the recovery-key mode.</div>}
      </OLFormGroup>
      <OLFormGroup>
        <OLFormLabel htmlFor="clbak-cfg-retention">Keep the last N backups in the repository (older ones remain in git history)</OLFormLabel>
        <OLFormControl id="clbak-cfg-retention" type="number" min={1} max={1000} value={retention} onChange={e => setRetention(e.target.value)} />
      </OLFormGroup>
      <OLFormCheckbox
        id="clbak-cfg-history"
        checked={includeHistory}
        onChange={e => setIncludeHistory(e.target.checked)}
        label="Include full edit history (larger backups; history is archived, not re-imported on restore)"
      />
      <div className="mt-2 d-flex gap-2 align-items-center">
        <OLButton variant="primary" disabled={!dirty || busy} isLoading={busy} onClick={save}>
          Save
        </OLButton>
        {saved && !dirty && <span className="small text-muted">Saved</span>}
      </div>
    </Section>
  )
}

function KeySection({ status, refresh }: { status: BackupStatus; refresh: () => Promise<unknown> }) {
  const cfg = status.config!
  const [rotate, setRotate] = useState(false)
  return (
    <Section title="Encryption key">
      <p className="mb-1">
        Mode: <b>{cfg.keyMode === 'stored' ? 'Recovery key (stored encrypted on the server)' : 'Passphrase (not stored)'}</b>
      </p>
      <p className="mb-2">
        Fingerprint: <code>{cfg.keyFingerprint}</code>{' '}
        <span className="small text-muted">— compare with the fingerprint in your recovery kit.</span>
      </p>
      <OLButton variant="secondary" onClick={() => setRotate(true)}>
        Change key…
      </OLButton>
      <RotateKeyModal
        show={rotate}
        repo={cfg.repo}
        onHide={() => setRotate(false)}
        onDone={() => {
          setRotate(false)
          refresh()
        }}
      />
    </Section>
  )
}

function HistorySection({ status }: { status: BackupStatus }) {
  const [runs, setRuns] = useState<RunInfo[] | null>(null)
  const lastId = status.current?.id + ':' + status.current?.status
  useEffect(() => {
    listRuns()
      .then(r => setRuns(r.runs))
      .catch(() => setRuns([]))
  }, [lastId])
  return (
    <Section title="Backup history">
      {!runs ? (
        <p className="text-muted">Loading…</p>
      ) : runs.length === 0 ? (
        <p className="text-muted">No backups yet.</p>
      ) : (
        <table className="table table-sm">
          <thead>
            <tr>
              <th>When</th>
              <th>Result</th>
              <th>Size</th>
              <th>Projects</th>
              <th>Key</th>
            </tr>
          </thead>
          <tbody>
            {runs.map(r => (
              <tr key={r.id}>
                <td title={new Date(r.startedAt).toLocaleString()}>
                  {timeAgo(r.startedAt)} {r.trigger === 'schedule' && <span className="text-muted small">(scheduled)</span>}
                </td>
                <td>
                  {r.status === 'ok' ? 'OK' : r.status === 'error' ? <span className="text-danger">{r.error ?? 'Failed'}</span> : `${r.status}…`}
                </td>
                <td>{formatBytes(r.size)}</td>
                <td>{r.projects ?? '—'}</td>
                <td>
                  <code className="small">{r.keyFingerprint?.slice(0, 9) ?? ''}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  )
}

function RestoreSection({ status, refresh }: { status: BackupStatus; refresh: () => Promise<unknown> }) {
  const [source, setSource] = useState<'repo' | 'file'>('repo')
  const [remote, setRemote] = useState<RemoteBackup[] | null>(null)
  const [pick, setPick] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [keyKind, setKeyKind] = useState<'stored' | 'key' | 'passphrase'>(status.config?.keyMode === 'stored' ? 'stored' : 'key')
  const [secret, setSecret] = useState('')
  const [uploadPct, setUploadPct] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [job, setJob] = useState<RestoreInfo | null>(status.restore)

  useEffect(() => {
    if (!status.configured) return
    listRemote()
      .then(r => {
        setRemote(r.backups)
        if (r.backups[0]) setPick(r.backups[0].manifestPath)
      })
      .catch(e => {
        setRemote([])
        setError(errorText(e))
      })
  }, [status.configured])

  useEffect(() => setJob(status.restore), [status.restore])

  useEffect(() => {
    if (!job || ['ok', 'error'].includes(job.status)) return
    const t = window.setTimeout(() => {
      restoreStatus(job.id)
        .then(r => setJob(r.restore))
        .catch(() => {})
    }, 2000)
    return () => window.clearTimeout(t)
  }, [job])

  const picked = remote?.find(r => r.manifestPath === pick)
  const storedMatches = !!status.config && status.config.keyMode === 'stored' && (!picked || picked.keyFingerprint === status.config.keyFingerprint)

  const go = async () => {
    setBusy(true)
    setError(null)
    try {
      let upload: string | undefined
      if (source === 'file') {
        // parts of a split backup (…part001, part002, …) are joined in name order; manifests are ignored
        const parts = files.filter(f => !f.name.endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name))
        if (!parts.length) return
        setUploadPct(0)
        upload = await uploadClbak(parts.length === 1 ? parts[0] : new Blob(parts), setUploadPct)
      }
      const r = await startRestore({
        upload,
        manifestPath: source === 'repo' ? pick : undefined,
        useStoredKey: keyKind === 'stored' || undefined,
        key: keyKind === 'key' ? secret.trim() : undefined,
        passphrase: keyKind === 'passphrase' ? secret : undefined,
      })
      setSecret('')
      setJob(r.restore)
      refresh()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
      setUploadPct(null)
    }
  }

  const running = !!job && !['ok', 'error'].includes(job.status)
  return (
    <Section title="Restore">
      <p className="small text-muted">
        Restored projects are added as new projects named “… (restored YYYY-MM-DD)” — nothing existing is overwritten. If you have no
        projects yet, original names are kept.
      </p>
      {error && <Notification type="error" content={error} className="mb-2" />}
      <OLFormGroup>
        <div className="form-check form-check-inline">
          <input className="form-check-input" type="radio" id="clbak-src-repo" checked={source === 'repo'} onChange={() => setSource('repo')} disabled={!status.configured} />
          <label className="form-check-label" htmlFor="clbak-src-repo">
            From the backup repository
          </label>
        </div>
        <div className="form-check form-check-inline">
          <input className="form-check-input" type="radio" id="clbak-src-file" checked={source === 'file'} onChange={() => setSource('file')} />
          <label className="form-check-label" htmlFor="clbak-src-file">
            Upload a .clbak file
          </label>
        </div>
      </OLFormGroup>
      {source === 'repo' ? (
        <OLFormGroup>
          <OLFormLabel htmlFor="clbak-restore-pick">Backup</OLFormLabel>
          <OLFormSelect id="clbak-restore-pick" value={pick} onChange={e => setPick(e.target.value)} disabled={!remote?.length}>
            {!remote && <option>Loading…</option>}
            {remote?.length === 0 && <option>No backups in the repository</option>}
            {(remote ?? []).map(r => (
              <option key={r.manifestPath} value={r.manifestPath}>
                {new Date(r.createdAt).toLocaleString()} · {formatBytes(r.size)} · {r.projects} projects · key {r.keyFingerprint.slice(0, 9)}
              </option>
            ))}
          </OLFormSelect>
        </OLFormGroup>
      ) : (
        <OLFormGroup>
          <OLFormLabel htmlFor="clbak-restore-file">Backup file (.clbak) — for a split backup select all its .partNNN files</OLFormLabel>
          <OLFormControl
            id="clbak-restore-file"
            type="file"
            multiple
            onChange={e => setFiles(Array.from((e.target as HTMLInputElement).files ?? []))}
          />
        </OLFormGroup>
      )}
      <OLFormGroup>
        <OLFormLabel htmlFor="clbak-restore-keykind">Decrypt with</OLFormLabel>
        <OLFormSelect id="clbak-restore-keykind" value={keyKind} onChange={e => setKeyKind(e.target.value as any)}>
          {status.config?.keyMode === 'stored' && <option value="stored">The current stored key{source === 'repo' && !storedMatches ? ' (does not match this backup)' : ''}</option>}
          <option value="key">A recovery key</option>
          <option value="passphrase">A passphrase</option>
        </OLFormSelect>
      </OLFormGroup>
      {keyKind !== 'stored' && (
        <OLFormGroup>
          <OLFormLabel htmlFor="clbak-restore-secret">{keyKind === 'key' ? 'Recovery key' : 'Passphrase'}</OLFormLabel>
          <OLFormControl id="clbak-restore-secret" type="password" autoComplete="off" value={secret} onChange={e => setSecret(e.target.value)} />
        </OLFormGroup>
      )}
      <OLButton
        variant="primary"
        disabled={busy || running || (source === 'repo' ? !pick : !files.length) || (keyKind !== 'stored' && !secret)}
        isLoading={busy}
        onClick={go}
      >
        Restore
      </OLButton>
      {uploadPct != null && <p className="small mt-2">Uploading… {Math.round(uploadPct * 100)}%</p>}
      {job && (
        <div className="mt-3">
          {running && (
            <>
              <p className="mb-1">{job.phaseText ?? 'Restoring…'}</p>
              <div className="progress">
                <div className="progress-bar" style={{ width: `${Math.round(job.progress * 100)}%` }} />
              </div>
            </>
          )}
          {job.status === 'error' && <Notification type="error" content={`Restore failed: ${job.error ?? 'unknown error'}`} />}
          {job.status === 'ok' && (
            <Notification
              type="success"
              content={
                <>
                  Restored {job.projects.length} project{job.projects.length === 1 ? '' : 's'}:{' '}
                  {job.projects.map((p, i) => (
                    <span key={p.id}>
                      {i > 0 && ', '}
                      <a href={`/project/${p.id}`}>{p.name}</a>
                    </span>
                  ))}
                </>
              }
            />
          )}
        </div>
      )}
    </Section>
  )
}

export default function BackupSettings() {
  const { status, error, refresh } = useBackupStatus()
  const [wizard, setWizard] = useState(false)
  const [disabling, setDisabling] = useState(false)
  if (!status) return error ? <Notification type="error" content={error} /> : <p className="text-muted">Loading backup settings…</p>
  return (
    <div className="cloudleaf-backup-settings">
      <p className="text-muted">
        Encrypted backups (AES-256-GCM) of all your projects, pushed to a GitHub repository. GitHub only ever sees encrypted data.
      </p>
      {!status.configured ? (
        <Section title="Set up">
          <OLButton variant="primary" onClick={() => setWizard(true)}>
            Set up encrypted backups…
          </OLButton>
        </Section>
      ) : (
        <>
          <StatusSection status={status} refresh={refresh} />
          <ConfigSection status={status} refresh={refresh} />
          <KeySection status={status} refresh={refresh} />
          <HistorySection status={status} />
        </>
      )}
      <RestoreSection status={status} refresh={refresh} />
      {status.configured && (
        <Section title="Turn off backups">
          <p className="small text-muted">Stops scheduled backups and forgets the stored key. Backups already on GitHub are kept.</p>
          <OLButton
            variant="danger"
            disabled={disabling}
            onClick={() => {
              if (!window.confirm('Turn off backups and forget the stored key? Make sure you have saved your recovery key.')) return
              setDisabling(true)
              disableBackups()
                .then(refresh)
                .finally(() => setDisabling(false))
            }}
          >
            Turn off backups
          </OLButton>
        </Section>
      )}
      <SetupWizard
        show={wizard}
        status={status}
        onHide={() => setWizard(false)}
        onDone={({ backupNow }) => {
          setWizard(false)
          refresh().then(() => {
            if (backupNow) runBackup().then(refresh)
          })
        }}
      />
    </div>
  )
}
