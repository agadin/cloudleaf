/**
 * Cloudleaf additions to the Share modal (frontend/PATCHES.md #21). Cloudleaf sends no email, so:
 * - every pending invite gets "Copy invite link" (GET /project/:id/invite/:inviteId/link, owner only);
 * - a hint under the invite form says what else the invitee needs (Cloudflare Access policy, or an
 *   account on this Cloudleaf in password mode), from the `ol-cloudleafSharing` meta;
 * - the password-mode instance administrator can tick "also let them create a Cloudleaf account"
 *   (sent as `cloudleafCreateAccount` by sendInviteParams in ../utils/api.ts).
 * English only (Cloudleaf UI strings are not in the upstream locale files).
 */
import { useState } from 'react'
import { getJSON } from '@/infrastructure/fetch-json'
import { useProjectContext } from '@/shared/context/project-context'
import OLButton from '@/shared/components/ol/ol-button'
import { ProjectMember } from '@/shared/context/types/project-metadata'
import { readJsonMeta } from '@/features/cloudleaf-settings/util/meta'

type SharingMeta = { authMode: 'access' | 'password'; isInstanceAdmin: boolean }

const sharingMeta = () => readJsonMeta<SharingMeta>('ol-cloudleafSharing')

// module state read by sendInviteParams (the invite form lives in upstream components)
let createAccount = false
export function cloudleafInviteExtras(): { cloudleafCreateAccount?: true } {
  return createAccount && sharingMeta()?.isInstanceAdmin ? { cloudleafCreateAccount: true } : {}
}

export function CloudleafSharingNotice() {
  const meta = sharingMeta()
  const [checked, setChecked] = useState(createAccount)
  if (!meta) return null
  return (
    <div className="cloudleaf-share-notice small text-muted">
      {meta.authMode === 'access' ? (
        <p className="mb-1">
          They also need access to this site: add their email to your
          Cloudflare Access policy. Cloudleaf sends no email; copy the invite
          link below and send it yourself.
        </p>
      ) : meta.isInstanceAdmin ? (
        <>
          <label className="d-flex align-items-start gap-2 mb-1">
            <input
              type="checkbox"
              checked={checked}
              onChange={e => {
                createAccount = e.target.checked
                setChecked(e.target.checked)
              }}
            />
            <span>
              Also let them create a Cloudleaf account (for people who
              don&apos;t have one yet)
            </span>
          </label>
          <p className="mb-1">
            Cloudleaf sends no email; copy the invite link below and send it
            yourself.
          </p>
        </>
      ) : (
        <p className="mb-1">
          They need an account on this Cloudleaf (ask your administrator).
          Cloudleaf sends no email; copy the invite link below and send it
          yourself.
        </p>
      )}
    </div>
  )
}

export function CopyInviteLinkButton({ invite }: { invite: ProjectMember }) {
  const { projectId } = useProjectContext()
  const [url, setUrl] = useState<string | null>(null)
  const [state, setState] = useState<
    'idle' | 'loading' | 'copied' | 'shown' | 'error'
  >('idle')

  const handleClick = async () => {
    setState('loading')
    try {
      const data = await getJSON<{ url: string }>(
        `/project/${projectId}/invite/${invite._id}/link`
      )
      setUrl(data.url)
      try {
        await navigator.clipboard.writeText(data.url)
        setState('copied')
      } catch {
        setState('shown') // no clipboard permission: the link is shown to copy by hand
      }
    } catch {
      setUrl(null)
      setState('error')
    }
  }

  return (
    <span className="cloudleaf-invite-link">
      <OLButton
        variant="link"
        className="btn-inline-link"
        onClick={handleClick}
        disabled={state === 'loading'}
        title="Resend makes a new link; the old one stops working"
      >
        {state === 'copied' ? 'Invite link copied' : 'Copy invite link'}
      </OLButton>
      {url && (
        <input
          readOnly
          className="form-control form-control-sm mt-1"
          value={url}
          aria-label={`Invite link for ${invite.email}`}
          onFocus={e => e.currentTarget.select()}
          data-testid="cloudleaf-invite-link"
        />
      )}
      {state === 'error' && (
        <span className="text-danger">
          {' '}
          Could not get the link. Use Resend to make a new one.
        </span>
      )}
    </span>
  )
}
