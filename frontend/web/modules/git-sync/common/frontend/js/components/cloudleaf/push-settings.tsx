// Cloudleaf: per-project push status + schedule, shown in the merge-overview modal (see frontend/PATCHES.md, gitsync).
import { useState } from 'react'
import { postJSON } from '@/infrastructure/fetch-json'
import OLFormGroup from '@/shared/components/ol/ol-form-group'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import Notification from '@/shared/components/notification'
import ScheduleSelect from './schedule-select'
import { errorText, formatTime, statusLabel, type PushStatus, type Schedule } from './util'

export default function PushSettings({ projectId, status, onChange }: { projectId: string; status: PushStatus; onChange?: (s: PushStatus) => void }) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const label = statusLabel(status)

  const setSchedule = (schedule: Schedule) => {
    setSaving(true)
    setError(null)
    postJSON(`/project/${projectId}/github-sync/settings`, { body: { schedule } })
      .then((s: PushStatus) => onChange?.({ ...status, ...s }))
      .catch(err => setError(errorText(err)))
      .finally(() => setSaving(false))
  }

  return (
    <div className="cloudleaf-push-settings">
      {label && <Notification type={label.type} content={label.text} />}
      {status.remoteError && <Notification type="warning" content={status.remoteError} />}
      {error && <Notification type="error" content={error} />}
      <OLFormGroup className="mt-2">
        <OLFormLabel htmlFor="cloudleaf-push-schedule">Automatic push</OLFormLabel>
        <ScheduleSelect id="cloudleaf-push-schedule" value={status.schedule ?? 'off'} onChange={setSchedule} disabled={saving} />
        {status.schedule && status.schedule !== 'off' && <div className="small text-muted mt-1">Next push: {formatTime(status.nextRunAt)}</div>}
      </OLFormGroup>
      <p className="small text-muted mb-0">
        Cloudleaf pushes one way: files changed in Cloudleaf overwrite the same files on GitHub; files that exist only on GitHub are kept.
      </p>
    </div>
  )
}
