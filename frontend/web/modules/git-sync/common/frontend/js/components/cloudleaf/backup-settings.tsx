// Cloudleaf: all-projects backup repository (projects/<slug>/…), shown in Account settings under the
// GitHub widget once a token is linked (see frontend/PATCHES.md, gitsync).
import { useCallback, useEffect, useState } from 'react'
import { deleteJSON, getJSON, postJSON } from '@/infrastructure/fetch-json'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import OLFormGroup from '@/shared/components/ol/ol-form-group'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import Notification from '@/shared/components/notification'
import ScheduleSelect from './schedule-select'
import { errorText, formatTime, statusLabel, type PushStatus, type Schedule } from './util'

type BackupState = PushStatus & { configured: boolean; message?: string }

export default function BackupSettings() {
  const [state, setState] = useState<BackupState | null>(null)
  const [repo, setRepo] = useState('')
  const [branch, setBranch] = useState('')
  const [schedule, setSchedule] = useState<Schedule>('daily')
  const [busy, setBusy] = useState<null | 'save' | 'push' | 'remove'>(null)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)

  const load = useCallback(() => {
    getJSON('/user/github-sync/backup')
      .then((s: BackupState) => {
        setState(s)
        if (s.configured) {
          setRepo(s.repoFullName ?? '')
          setBranch(s.branch ?? '')
          setSchedule(s.schedule ?? 'daily')
        }
      })
      .catch(err => setError(errorText(err)))
  }, [])

  useEffect(load, [load])

  const run = (kind: 'save' | 'push' | 'remove', p: Promise<any>) => {
    setBusy(kind)
    setError(null)
    setInfo(null)
    p.then((s: BackupState & { result?: { message?: string } }) => {
      setState(s)
      if (s.result?.message) setInfo(s.result.message)
      if (kind === 'save') setEditing(false)
    })
      .catch(err => {
        setError(errorText(err))
        load()
      })
      .finally(() => setBusy(null))
  }

  const save = () =>
    run('save', postJSON('/user/github-sync/backup', { body: { repoFullName: repo.trim(), branch: branch.trim() || undefined, schedule } }))
  const push = () => run('push', postJSON('/user/github-sync/backup/push', { body: {} }))
  const remove = () => run('remove', deleteJSON('/user/github-sync/backup'))
  const saveSchedule = (s: Schedule) => {
    setSchedule(s)
    run('save', postJSON('/user/github-sync/backup', { body: { schedule: s } }))
  }

  if (!state) return null
  const label = state.configured ? statusLabel(state) : null
  const showForm = !state.configured || editing

  return (
    <div className="cloudleaf-backup-settings mt-3">
      <h5>Backup repository</h5>
      <p className="small">
        Push every project into one repository, each under <code>projects/&lt;name&gt;/</code>. Unchanged projects are skipped.
      </p>
      {error && <Notification type="error" content={error} />}
      {info && <Notification type="info" content={info} />}
      {label && <Notification type={label.type} content={label.text} />}

      {state.configured && !editing && (
        <div className="small mb-2">
          <a href={`https://github.com/${state.repoFullName}/tree/${encodeURIComponent(state.branch ?? 'main')}`} target="_blank" rel="noreferrer noopener">
            {state.repoFullName} ({state.branch})
          </a>
          {state.schedule !== 'off' && <> · next backup {formatTime(state.nextRunAt)}</>}
        </div>
      )}

      {showForm && (
        <>
          <OLFormGroup>
            <OLFormLabel htmlFor="cloudleaf-backup-repo">Repository (owner/name, must exist and be included in the token's repository access)</OLFormLabel>
            <OLFormControl id="cloudleaf-backup-repo" type="text" placeholder="you/cloudleaf-backup" value={repo} onChange={e => setRepo(e.target.value)} />
          </OLFormGroup>
          <OLFormGroup>
            <OLFormLabel htmlFor="cloudleaf-backup-branch">Branch (optional)</OLFormLabel>
            <OLFormControl id="cloudleaf-backup-branch" type="text" placeholder="default branch" value={branch} onChange={e => setBranch(e.target.value)} />
          </OLFormGroup>
        </>
      )}

      <OLFormGroup>
        <OLFormLabel htmlFor="cloudleaf-backup-schedule">Automatic backup</OLFormLabel>
        <ScheduleSelect
          id="cloudleaf-backup-schedule"
          value={schedule}
          disabled={!!busy}
          onChange={s => (state.configured && !editing ? saveSchedule(s) : setSchedule(s))}
        />
      </OLFormGroup>

      <div className="d-flex gap-2 flex-wrap">
        {showForm ? (
          <>
            <OLButton variant="primary" onClick={save} disabled={!repo.trim() || !!busy} isLoading={busy === 'save'}>
              Save backup repository
            </OLButton>
            {editing && (
              <OLButton variant="secondary" onClick={() => setEditing(false)}>
                Cancel
              </OLButton>
            )}
          </>
        ) : (
          <>
            <OLButton variant="primary" onClick={push} disabled={!!busy} isLoading={busy === 'push'}>
              Back up now
            </OLButton>
            <OLButton variant="secondary" onClick={() => setEditing(true)} disabled={!!busy}>
              Change repository
            </OLButton>
            <OLButton variant="danger-ghost" onClick={remove} disabled={!!busy} isLoading={busy === 'remove'}>
              Remove
            </OLButton>
          </>
        )}
      </div>
    </div>
  )
}
