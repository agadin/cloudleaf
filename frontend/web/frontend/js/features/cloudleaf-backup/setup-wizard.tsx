// Cloudleaf backups: short setup wizard (GitHub token → repository → key mode/schedule → recovery key).
// Also reused for "rotate key" (only the key steps).
import { useEffect, useState } from 'react'
import { postJSON } from '@/infrastructure/fetch-json'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import OLFormGroup from '@/shared/components/ol/ol-form-group'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import OLFormSelect from '@/shared/components/ol/ol-form-select'
import OLFormCheckbox from '@/shared/components/ol/ol-form-checkbox'
import { OLModal, OLModalBody, OLModalFooter, OLModalHeader, OLModalTitle } from '@/shared/components/ol/ol-modal'
import Notification from '@/shared/components/notification'
import {
  confirmKey,
  downloadRecoveryKit,
  errorText,
  listRepos,
  rotateKey,
  setup,
  type BackupStatus,
  type KeyMode,
  type Schedule,
} from './api'

const PAT_URL =
  'https://github.com/settings/personal-access-tokens/new?name=Cloudleaf+backups&description=Cloudleaf+encrypted+backups&contents=write&metadata=read'

type Step = 'token' | 'repo' | 'key' | 'reveal' | 'done'

export const MIN_PASSPHRASE = 12

export function KeyModeFields({
  keyMode,
  setKeyMode,
  passphrase,
  setPassphrase,
  passphrase2,
  setPassphrase2,
}: {
  keyMode: KeyMode
  setKeyMode: (m: KeyMode) => void
  passphrase: string
  setPassphrase: (s: string) => void
  passphrase2: string
  setPassphrase2: (s: string) => void
}) {
  return (
    <>
      <OLFormGroup>
        <OLFormLabel>Encryption key</OLFormLabel>
        <div className="form-check">
          <input className="form-check-input" type="radio" id="clbak-mode-stored" checked={keyMode === 'stored'} onChange={() => setKeyMode('stored')} />
          <label className="form-check-label" htmlFor="clbak-mode-stored">
            <b>Recovery key</b> (recommended) — Cloudleaf generates a random key, keeps it encrypted on the server so scheduled backups
            work, and shows it to you once. Save it in your password manager.
          </label>
        </div>
        <div className="form-check mt-2">
          <input
            className="form-check-input"
            type="radio"
            id="clbak-mode-pass"
            checked={keyMode === 'passphrase'}
            onChange={() => setKeyMode('passphrase')}
          />
          <label className="form-check-label" htmlFor="clbak-mode-pass">
            <b>Passphrase</b> — the key is derived from a passphrase you type for every backup. Nothing is stored on the server, so
            scheduled backups are not possible.
          </label>
        </div>
      </OLFormGroup>
      {keyMode === 'passphrase' && (
        <>
          <OLFormGroup>
            <OLFormLabel htmlFor="clbak-pass1">Passphrase (at least {MIN_PASSPHRASE} characters)</OLFormLabel>
            <OLFormControl id="clbak-pass1" type="password" autoComplete="new-password" value={passphrase} onChange={e => setPassphrase(e.target.value)} />
          </OLFormGroup>
          <OLFormGroup>
            <OLFormLabel htmlFor="clbak-pass2">Repeat passphrase</OLFormLabel>
            <OLFormControl id="clbak-pass2" type="password" autoComplete="new-password" value={passphrase2} onChange={e => setPassphrase2(e.target.value)} />
          </OLFormGroup>
          <p className="small text-muted">If you forget the passphrase your backups cannot be decrypted by anyone.</p>
        </>
      )}
    </>
  )
}

export const passphraseOk = (mode: KeyMode, p1: string, p2: string) => mode === 'stored' || (p1.length >= MIN_PASSPHRASE && p1 === p2)

/** Shows a freshly generated recovery key once, with copy + download, and requires confirming it was saved. */
export function RevealKey({
  recoveryKey,
  fingerprint,
  repo,
  onConfirmed,
}: {
  recoveryKey: string
  fingerprint: string
  repo: string
  onConfirmed: () => void
}) {
  const [saved, setSaved] = useState(false)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <div className="cloudleaf-backup-reveal">
      <Notification
        type="warning"
        content="This is the only time Cloudleaf shows your recovery key. Without it, backups can only be restored while this Cloudleaf instance still has the key."
      />
      <OLFormGroup className="mt-3">
        <OLFormLabel htmlFor="clbak-recovery-key">Recovery key</OLFormLabel>
        <div className="d-flex gap-2">
          <OLFormControl id="clbak-recovery-key" readOnly value={recoveryKey} className="font-monospace" onFocus={e => e.currentTarget.select()} />
          <OLButton
            variant="secondary"
            onClick={() => {
              navigator.clipboard?.writeText(recoveryKey).then(() => setCopied(true))
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </OLButton>
        </div>
        <div className="small text-muted mt-1">
          Fingerprint: <code>{fingerprint}</code>
        </div>
      </OLFormGroup>
      <OLButton variant="secondary" onClick={() => downloadRecoveryKit(recoveryKey, fingerprint, repo)}>
        Download recovery kit
      </OLButton>
      <OLFormCheckbox
        className="mt-3"
        id="clbak-saved"
        checked={saved}
        onChange={e => setSaved(e.target.checked)}
        label="I have saved the recovery key somewhere safe"
      />
      {error && <Notification type="error" content={error} />}
      <div className="mt-3">
        <OLButton
          variant="primary"
          disabled={!saved || busy}
          isLoading={busy}
          onClick={() => {
            setBusy(true)
            confirmKey(fingerprint)
              .then(onConfirmed)
              .catch(e => setError(errorText(e)))
              .finally(() => setBusy(false))
          }}
        >
          Continue
        </OLButton>
      </div>
    </div>
  )
}

export function SetupWizard({
  show,
  status,
  onHide,
  onDone,
}: {
  show: boolean
  status: BackupStatus | null
  onHide: () => void
  onDone: (opts: { backupNow: boolean }) => void
}) {
  const [step, setStep] = useState<Step>('repo')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [token, setToken] = useState('')
  const [repos, setRepos] = useState<Array<{ fullName: string; private: boolean }> | null>(null)
  const [repoChoice, setRepoChoice] = useState<string>('__new__')
  const [newRepo, setNewRepo] = useState('cloudleaf-backups')
  const [keyMode, setKeyMode] = useState<KeyMode>('stored')
  const [p1, setP1] = useState('')
  const [p2, setP2] = useState('')
  const [schedule, setSchedule] = useState<Schedule>('daily')
  const [reveal, setReveal] = useState<{ key: string; fingerprint: string; repo: string } | null>(null)

  useEffect(() => {
    if (!show) return
    setError(null)
    setStep(status?.github.linked ? 'repo' : 'token')
  }, [show, status?.github.linked])

  useEffect(() => {
    if (!show || step !== 'repo' || repos) return
    listRepos()
      .then(r => {
        setRepos(r.repos)
        const existing = r.repos.find(x => /cloudleaf-backups?$/i.test(x.fullName))
        if (existing) setRepoChoice(existing.fullName)
      })
      .catch(e => setError(errorText(e)))
  }, [show, step, repos])

  const saveToken = () => {
    setBusy(true)
    setError(null)
    postJSON('/user/github-sync/token', { body: { token: token.trim() } })
      .then(() => {
        setToken('')
        setStep('repo')
      })
      .catch(e => setError(errorText(e)))
      .finally(() => setBusy(false))
  }

  const finish = () => {
    setBusy(true)
    setError(null)
    setup({
      ...(repoChoice === '__new__' ? { createRepo: newRepo.trim() } : { repo: repoChoice }),
      keyMode,
      passphrase: keyMode === 'passphrase' ? p1 : undefined,
      schedule: keyMode === 'passphrase' ? 'off' : schedule,
    })
      .then(r => {
        setP1('')
        setP2('')
        if (r.recoveryKey) {
          setReveal({ key: r.recoveryKey, fingerprint: r.fingerprint, repo: r.repo })
          setStep('reveal')
        } else setStep('done')
      })
      .catch(e => setError(errorText(e)))
      .finally(() => setBusy(false))
  }

  const close = () => {
    // never leave the revealed key in memory longer than needed
    if (step === 'reveal') return
    setReveal(null)
    onHide()
  }

  return (
    <OLModal show={show} onHide={close} size="lg" id="cloudleaf-backup-setup">
      <OLModalHeader closeButton={step !== 'reveal'}>
        <OLModalTitle>Set up encrypted backups</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        {error && <Notification type="error" content={error} className="mb-3" />}
        {step === 'token' && (
          <>
            <p>
              Backups are encrypted on the server and pushed to a private GitHub repository. Create a{' '}
              <a href={PAT_URL} target="_blank" rel="noreferrer noopener">
                fine-grained personal access token
              </a>{' '}
              with <b>Contents: Read and write</b> on the backup repository (optionally <b>Administration: Read and write</b> so
              Cloudleaf can create the repository for you), then paste it here.
            </p>
            <OLFormGroup>
              <OLFormLabel htmlFor="clbak-pat">Personal access token</OLFormLabel>
              <OLFormControl
                id="clbak-pat"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="github_pat_…"
                value={token}
                onChange={e => setToken(e.target.value)}
              />
            </OLFormGroup>
          </>
        )}
        {step === 'repo' && (
          <>
            <OLFormGroup>
              <OLFormLabel htmlFor="clbak-repo">Backup repository</OLFormLabel>
              <OLFormSelect id="clbak-repo" value={repoChoice} onChange={e => setRepoChoice(e.target.value)} disabled={!repos}>
                <option value="__new__">Create a new private repository…</option>
                {(repos ?? []).map(r => (
                  <option key={r.fullName} value={r.fullName}>
                    {r.fullName}
                    {r.private ? '' : ' (public!)'}
                  </option>
                ))}
              </OLFormSelect>
            </OLFormGroup>
            {repoChoice === '__new__' && (
              <OLFormGroup>
                <OLFormLabel htmlFor="clbak-newrepo">New repository name</OLFormLabel>
                <OLFormControl id="clbak-newrepo" value={newRepo} onChange={e => setNewRepo(e.target.value)} />
              </OLFormGroup>
            )}
            <p className="small text-muted">Backups are encrypted, but a private repository is still recommended.</p>
          </>
        )}
        {step === 'key' && (
          <>
            <KeyModeFields keyMode={keyMode} setKeyMode={setKeyMode} passphrase={p1} setPassphrase={setP1} passphrase2={p2} setPassphrase2={setP2} />
            {keyMode === 'stored' && (
              <OLFormGroup>
                <OLFormLabel htmlFor="clbak-schedule">Automatic backups</OLFormLabel>
                <OLFormSelect id="clbak-schedule" value={schedule} onChange={e => setSchedule(e.target.value as Schedule)}>
                  <option value="daily">Every day</option>
                  <option value="weekly">Every week</option>
                  <option value="off">Off (only when I click “Back up now”)</option>
                </OLFormSelect>
              </OLFormGroup>
            )}
          </>
        )}
        {step === 'reveal' && reveal && (
          <RevealKey recoveryKey={reveal.key} fingerprint={reveal.fingerprint} repo={reveal.repo} onConfirmed={() => setStep('done')} />
        )}
        {step === 'done' && <p>Backups are set up. Your first backup can start right away.</p>}
      </OLModalBody>
      {step !== 'reveal' && (
        <OLModalFooter>
          {step === 'token' && (
            <OLButton variant="primary" disabled={!token.trim() || busy} isLoading={busy} onClick={saveToken}>
              Save token
            </OLButton>
          )}
          {step === 'repo' && (
            <OLButton variant="primary" disabled={repoChoice === '__new__' && !newRepo.trim()} onClick={() => setStep('key')}>
              Next
            </OLButton>
          )}
          {step === 'key' && (
            <>
              <OLButton variant="secondary" onClick={() => setStep('repo')}>
                Back
              </OLButton>
              <OLButton variant="primary" disabled={!passphraseOk(keyMode, p1, p2) || busy} isLoading={busy} onClick={finish}>
                Set up backups
              </OLButton>
            </>
          )}
          {step === 'done' && (
            <>
              <OLButton variant="secondary" onClick={() => onDone({ backupNow: false })}>
                Close
              </OLButton>
              {keyMode === 'stored' && (
                <OLButton variant="primary" onClick={() => onDone({ backupNow: true })}>
                  Back up now
                </OLButton>
              )}
            </>
          )}
        </OLModalFooter>
      )}
    </OLModal>
  )
}

/** Rotate key modal: new key (or passphrase) for future backups; old backups keep needing the old key. */
export function RotateKeyModal({ show, repo, onHide, onDone }: { show: boolean; repo: string; onHide: () => void; onDone: () => void }) {
  const [keyMode, setKeyMode] = useState<KeyMode>('stored')
  const [p1, setP1] = useState('')
  const [p2, setP2] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reveal, setReveal] = useState<{ key: string; fingerprint: string } | null>(null)
  const submit = () => {
    setBusy(true)
    setError(null)
    rotateKey({ keyMode, passphrase: keyMode === 'passphrase' ? p1 : undefined })
      .then(r => {
        setP1('')
        setP2('')
        if (r.recoveryKey) setReveal({ key: r.recoveryKey, fingerprint: r.fingerprint })
        else onDone()
      })
      .catch(e => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  return (
    <OLModal show={show} onHide={() => !reveal && onHide()} id="cloudleaf-backup-rotate">
      <OLModalHeader closeButton={!reveal}>
        <OLModalTitle>Change backup key</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        {error && <Notification type="error" content={error} className="mb-3" />}
        {reveal ? (
          <RevealKey recoveryKey={reveal.key} fingerprint={reveal.fingerprint} repo={repo} onConfirmed={onDone} />
        ) : (
          <>
            <p className="small">
              New backups will use the new key. Existing backups stay encrypted with the old key — keep the old recovery key (or
              passphrase) as long as you keep those backups.
            </p>
            <KeyModeFields keyMode={keyMode} setKeyMode={setKeyMode} passphrase={p1} setPassphrase={setP1} passphrase2={p2} setPassphrase2={setP2} />
          </>
        )}
      </OLModalBody>
      {!reveal && (
        <OLModalFooter>
          <OLButton variant="secondary" onClick={onHide}>
            Cancel
          </OLButton>
          <OLButton variant="primary" disabled={!passphraseOk(keyMode, p1, p2) || busy} isLoading={busy} onClick={submit}>
            Generate new key
          </OLButton>
        </OLModalFooter>
      )}
    </OLModal>
  )
}
