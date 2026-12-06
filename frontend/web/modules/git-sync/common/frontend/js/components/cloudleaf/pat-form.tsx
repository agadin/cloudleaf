// Cloudleaf: paste-a-PAT form replacing the upstream OAuth "Link" flow (see frontend/PATCHES.md, gitsync).
import { useState } from 'react'
import { postJSON } from '@/infrastructure/fetch-json'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import OLFormGroup from '@/shared/components/ol/ol-form-group'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import Notification from '@/shared/components/notification'
import { errorText } from './util'

export const PAT_HELP_URL =
  'https://github.com/settings/personal-access-tokens/new?name=Cloudleaf&description=Cloudleaf+git+sync&contents=write&metadata=read'

export function PatInstructions() {
  return (
    <div className="small">
      <p className="mb-1">
        Create a{' '}
        <a href={PAT_HELP_URL} target="_blank" rel="noreferrer noopener">
          fine-grained personal access token
        </a>{' '}
        on GitHub with:
      </p>
      <ul className="mb-2">
        <li>
          <b>Repository access</b>: the repositories Cloudleaf should push to (or All repositories)
        </li>
        <li>
          <b>Contents</b>: Read and write; <b>Metadata</b>: Read-only (automatic)
        </li>
        <li>
          Optional: <b>Administration</b>: Read and write (All repositories) to let Cloudleaf create repositories
        </li>
      </ul>
      <p className="mb-2">The token is stored encrypted and only used to push from Cloudleaf to GitHub.</p>
    </div>
  )
}

export default function PatForm({ onLinked, onCancel }: { onLinked: (login: string) => void; onCancel?: () => void }) {
  const [token, setToken] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const save = () => {
    setSaving(true)
    setError(null)
    postJSON('/user/github-sync/token', { body: { token: token.trim() } })
      .then((r: { login: string }) => {
        setToken('')
        onLinked(r.login)
      })
      .catch(err => setError(errorText(err)))
      .finally(() => setSaving(false))
  }

  return (
    <div className="cloudleaf-pat-form">
      <PatInstructions />
      {error && <Notification type="error" content={error} />}
      <OLFormGroup>
        <OLFormLabel htmlFor="cloudleaf-github-pat">Personal access token</OLFormLabel>
        <OLFormControl
          id="cloudleaf-github-pat"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="github_pat_…"
          value={token}
          onChange={e => setToken(e.target.value)}
        />
      </OLFormGroup>
      <div className="d-flex gap-2">
        <OLButton variant="primary" onClick={save} disabled={!token.trim() || saving} isLoading={saving}>
          Save token
        </OLButton>
        {onCancel && (
          <OLButton variant="secondary" onClick={onCancel}>
            Cancel
          </OLButton>
        )}
      </div>
    </div>
  )
}
