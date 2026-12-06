import { useState } from 'react'
import getMeta from '@/utils/meta'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import { InfoRow, Setting } from '../controls'
import { useCloudleafSettings } from '../../context/settings-context'

export function AccountName() {
  const user = getMeta('ol-user')
  const { saveProfile } = useCloudleafSettings()
  const [first, setFirst] = useState<string>(user?.first_name ?? '')
  const [last, setLast] = useState<string>(user?.last_name ?? '')
  const [saved, setSaved] = useState({ first: user?.first_name ?? '', last: user?.last_name ?? '' })
  const dirty = first !== saved.first || last !== saved.last
  return (
    <Setting controlId="cl-first-name" label="Name" description="Shown on history entries, chat messages and comments.">
      <form
        className="cl-settings-name-form"
        onSubmit={e => {
          e.preventDefault()
          saveProfile(first.trim(), last.trim()).then(() => setSaved({ first: first.trim(), last: last.trim() }))
        }}
      >
        <OLFormControl id="cl-first-name" size="sm" placeholder="First name" aria-label="First name" value={first} maxLength={255} onChange={e => setFirst(e.target.value)} />
        <OLFormControl id="cl-last-name" size="sm" placeholder="Last name" aria-label="Last name" value={last} maxLength={255} onChange={e => setLast(e.target.value)} />
        <OLButton type="submit" size="sm" variant="primary" disabled={!dirty}>
          Save
        </OLButton>
      </form>
    </Setting>
  )
}

export function AccountEmail() {
  const email = getMeta('ol-usersEmail')
  const { info } = useCloudleafSettings()
  const description =
    info.authMode === 'password'
      ? 'Your login email. An administrator can change it only by inviting a new address.'
      : 'Your identity comes from Cloudflare Access and cannot be changed here.'
  return (
    <InfoRow id="cl-email" label="Email" description={description}>
      <span translate="no">{email}</span>
    </InfoRow>
  )
}

export function AccountSignOut() {
  const { info } = useCloudleafSettings()
  return (
    <Setting
      controlId="cl-sign-out"
      label="Sign out"
      description={info.authMode === 'password' ? 'Ends your Cloudleaf session on this device.' : 'Ends your Cloudflare Access session on this device.'}
    >
      <OLButton id="cl-sign-out" size="sm" variant="secondary" href={info.signOutUrl} leadingIcon="logout">
        Sign out
      </OLButton>
    </Setting>
  )
}

/** Password mode only: server-rendered change-password page. */
export function AccountPassword() {
  return (
    <Setting controlId="cl-change-password" label="Password" description="Change your password. Other devices are signed out.">
      <OLButton id="cl-change-password" size="sm" variant="secondary" href="/user/password" leadingIcon="key">
        Change password
      </OLButton>
    </Setting>
  )
}

/** Password mode, administrators only: invite users, reset links, remove access. */
export function AccountUsers() {
  return (
    <Setting controlId="cl-manage-users" label="Users" description="Invite people, create password reset links, remove access.">
      <OLButton id="cl-manage-users" size="sm" variant="secondary" href="/admin/users" leadingIcon="group">
        Manage users
      </OLButton>
    </Setting>
  )
}
