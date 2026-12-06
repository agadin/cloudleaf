// Cloudleaf: push schedule picker (see frontend/PATCHES.md, gitsync).
import OLFormSelect from '@/shared/components/ol/ol-form-select'
import { SCHEDULE_LABELS, type Schedule } from './util'

export default function ScheduleSelect({ id, value, onChange, disabled }: { id: string; value: Schedule; onChange: (s: Schedule) => void; disabled?: boolean }) {
  return (
    <OLFormSelect id={id} value={value} disabled={disabled} onChange={e => onChange(e.target.value as Schedule)}>
      {(Object.keys(SCHEDULE_LABELS) as Schedule[]).map(s => (
        <option key={s} value={s}>
          {SCHEDULE_LABELS[s]}
        </option>
      ))}
    </OLFormSelect>
  )
}
