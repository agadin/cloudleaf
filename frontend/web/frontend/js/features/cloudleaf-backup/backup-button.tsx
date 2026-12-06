// Cloudleaf: one-click "Back up now" for the dashboard top bar, with live status
// (never / last backup time / running % / error). First click without setup opens the setup wizard.
// Usage: import BackupButton from '@/features/cloudleaf-backup/backup-button'; <BackupButton />
import { useState } from 'react'
import OLButton from '@/shared/components/ol/ol-button'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import MaterialIcon from '@/shared/components/material-icon'
import OLSpinner from '@/shared/components/ol/ol-spinner'
import { OLModal, OLModalBody, OLModalFooter, OLModalHeader, OLModalTitle } from '@/shared/components/ol/ol-modal'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import Notification from '@/shared/components/notification'
import { errorText, formatBytes, isRunning, runBackup, timeAgo, useBackupStatus, type BackupStatus } from './api'
import { SetupWizard } from './setup-wizard'

export function backupSummary(s: BackupStatus | null): { label: string; detail: string; state: 'none' | 'ok' | 'running' | 'error' | 'warn' } {
  if (!s) return { label: 'Back up', detail: 'Loading backup status…', state: 'none' }
  if (!s.configured) return { label: 'Set up backups', detail: 'Encrypted backups to GitHub are not set up yet.', state: 'none' }
  const cur = s.current
  if (isRunning(cur)) {
    const pct = Math.round((cur!.progress ?? 0) * 100)
    return { label: `Backing up ${pct}%`, detail: cur!.phaseText ?? 'Backup in progress…', state: 'running' }
  }
  if (cur?.status === 'error') return { label: 'Backup failed', detail: cur.error ?? 'The last backup failed.', state: 'error' }
  const last = s.lastSuccess
  if (!last) return { label: 'Back up now', detail: 'No backup yet.', state: 'warn' }
  return {
    label: `Backed up ${timeAgo(last.finishedAt)}`,
    detail: `Last backup ${new Date(last.finishedAt ?? last.startedAt).toLocaleString()} · ${formatBytes(last.size)} · ${last.projects ?? 0} projects. Click to back up now.`,
    state: s.config?.keyConfirmed === false ? 'warn' : 'ok',
  }
}

const ICON: Record<string, string> = { none: 'backup', ok: 'cloud_done', running: 'cloud_sync', error: 'cloud_off', warn: 'cloud_upload' }

export default function BackupButton({ className }: { className?: string }) {
  const { status, refresh } = useBackupStatus()
  const [wizard, setWizard] = useState(false)
  const [askPass, setAskPass] = useState(false)
  const [passphrase, setPassphrase] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const summary = backupSummary(status)
  const running = summary.state === 'running'

  const start = (pass?: string) => {
    setStarting(true)
    setError(null)
    runBackup(pass)
      .then(() => {
        setAskPass(false)
        setPassphrase('')
        return refresh()
      })
      .catch(e => setError(errorText(e)))
      .finally(() => setStarting(false))
  }

  const onClick = () => {
    if (!status || running) return
    if (!status.configured) return setWizard(true)
    if (status.config?.keyMode === 'passphrase') return setAskPass(true)
    start()
  }

  return (
    <>
      <OLTooltip id="cloudleaf-backup-tooltip" description={error ?? summary.detail} overlayProps={{ placement: 'bottom' }}>
        <OLButton
          variant={summary.state === 'error' ? 'danger' : 'secondary'}
          size="sm"
          className={`cloudleaf-backup-button cloudleaf-backup-${summary.state} ${className ?? ''}`}
          onClick={onClick}
          disabled={!status || starting}
          aria-label={summary.detail}
        >
          {running ? <OLSpinner size="sm" /> : <MaterialIcon type={ICON[summary.state]} />}
          <span className="ms-1">{summary.label}</span>
        </OLButton>
      </OLTooltip>
      <SetupWizard
        show={wizard}
        status={status}
        onHide={() => setWizard(false)}
        onDone={({ backupNow }) => {
          setWizard(false)
          refresh().then(() => backupNow && start())
        }}
      />
      <OLModal show={askPass} onHide={() => setAskPass(false)} id="cloudleaf-backup-passphrase">
        <OLModalHeader closeButton>
          <OLModalTitle>Back up now</OLModalTitle>
        </OLModalHeader>
        <OLModalBody>
          {error && <Notification type="error" content={error} className="mb-3" />}
          <OLFormLabel htmlFor="clbak-run-pass">Backup passphrase</OLFormLabel>
          <OLFormControl
            id="clbak-run-pass"
            type="password"
            autoComplete="current-password"
            value={passphrase}
            onChange={e => setPassphrase(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && passphrase && start(passphrase)}
          />
        </OLModalBody>
        <OLModalFooter>
          <OLButton variant="secondary" onClick={() => setAskPass(false)}>
            Cancel
          </OLButton>
          <OLButton variant="primary" disabled={!passphrase || starting} isLoading={starting} onClick={() => start(passphrase)}>
            Start backup
          </OLButton>
        </OLModalFooter>
      </OLModal>
    </>
  )
}
