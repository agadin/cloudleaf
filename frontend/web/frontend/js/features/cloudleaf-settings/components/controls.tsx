/** Thin wrappers over the editor-settings rows (ide-settings) used by every /settings category. */
import React from 'react'
import Setting from '@/features/ide-settings/components/setting'
import DropdownSetting, { type Optgroup, type Option } from '@/features/ide-settings/components/dropdown-setting'
import ToggleSetting from '@/features/ide-settings/components/toggle-setting'

export { Setting, DropdownSetting, ToggleSetting }
export type { Option, Optgroup }

/** A read-only value row. */
export function InfoRow({ id, label, description, children }: { id: string; label: string; description?: React.ReactNode; children: React.ReactNode }) {
  return (
    <Setting controlId={id} label={label} description={description}>
      <div id={id} className="cl-settings-value">
        {children}
      </div>
    </Setting>
  )
}

/** A full-width block (lists, tables, embedded widgets) with a title + description. */
export function BlockRow({ id, label, description, children, actions }: { id: string; label: string; description?: React.ReactNode; children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div id={`setting-${id}`} className="cl-settings-block">
      <div className="cl-settings-block-header">
        <div>
          <div className="ide-setting-title">{label}</div>
          {description && <div className="ide-setting-description">{description}</div>}
        </div>
        {actions && <div className="cl-settings-block-actions">{actions}</div>}
      </div>
      <div className="cl-settings-block-body">{children}</div>
    </div>
  )
}

export function Kbd({ combo }: { combo: string }) {
  const parts = combo.split(/\s*\+\s*/)
  return (
    <span className="cl-kbd-combo">
      {parts.map((p, i) => (
        <React.Fragment key={i}>
          {i > 0 && <span className="cl-kbd-plus">+</span>}
          <kbd>{p}</kbd>
        </React.Fragment>
      ))}
    </span>
  )
}
