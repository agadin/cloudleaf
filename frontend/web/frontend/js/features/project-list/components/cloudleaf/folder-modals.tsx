// Cloudleaf dashboard: "Move to folder" picker and a small confirm dialog.
import { useEffect, useState } from 'react'
import classNames from 'classnames'
import { Folder, House } from '@phosphor-icons/react'
import {
  OLModal,
  OLModalBody,
  OLModalFooter,
  OLModalHeader,
  OLModalTitle,
} from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'
import { CloudleafFolder, useCloudleafFolders } from './folders-context'

type PickerProps = {
  show: boolean
  title: string
  /** Folder currently holding the item(s), highlighted as "current". */
  currentFolderId?: string | null
  /** Folders that cannot be chosen (moving a folder: itself + descendants). */
  disabledIds?: Set<string>
  onHide: () => void
  onPick: (folderId: string | null) => Promise<void>
}

export function FolderPickerModal({
  show,
  title,
  currentFolderId,
  disabledIds,
  onHide,
  onPick,
}: PickerProps) {
  const { childrenOf, createFolder } = useCloudleafFolders()
  const [selected, setSelected] = useState<string | null>(
    currentFolderId ?? null
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [newName, setNewName] = useState('')

  useEffect(() => {
    if (show) {
      setSelected(currentFolderId ?? null)
      setError(null)
      setNewName('')
    }
  }, [show, currentFolderId])

  const rows: Array<{ folder: CloudleafFolder; depth: number }> = []
  const walk = (parentId: string | null, depth: number) => {
    for (const f of childrenOf(parentId)) {
      rows.push({ folder: f, depth })
      walk(f.id, depth + 1)
    }
  }
  walk(null, 0)

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      await onPick(selected)
      onHide()
    } catch (e: any) {
      setError(e?.data?.message ?? e?.message ?? 'Something went wrong')
    } finally {
      setBusy(false)
    }
  }

  const addFolder = async () => {
    const name = newName.trim()
    if (!name) return
    try {
      const f = await createFolder(name, selected)
      setSelected(f.id)
      setNewName('')
    } catch (e: any) {
      setError(e?.data?.message ?? 'Could not create the folder')
    }
  }

  return (
    <OLModal show={show} onHide={onHide} size="sm" id="cl-folder-picker">
      <OLModalHeader>
        <OLModalTitle>{title}</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        {error && <Notification type="error" content={error} />}
        <div className="cl-folder-picker" role="listbox" aria-label="Folders">
          <button
            type="button"
            role="option"
            aria-selected={selected === null}
            className={classNames('cl-folder-picker-row', {
              active: selected === null,
            })}
            onClick={() => setSelected(null)}
          >
            <House size={16} />
            <span>No folder (top level)</span>
            {currentFolderId === null && (
              <span className="cl-folder-picker-current">current</span>
            )}
          </button>
          {rows.map(({ folder, depth }) => {
            const disabled = disabledIds?.has(folder.id)
            return (
              <button
                type="button"
                role="option"
                key={folder.id}
                aria-selected={selected === folder.id}
                disabled={disabled}
                className={classNames('cl-folder-picker-row', {
                  active: selected === folder.id,
                })}
                style={{ paddingLeft: `${12 + depth * 18}px` }}
                onClick={() => setSelected(folder.id)}
              >
                <Folder size={16} weight="duotone" />
                <span className="text-truncate">{folder.name}</span>
                {currentFolderId === folder.id && (
                  <span className="cl-folder-picker-current">current</span>
                )}
              </button>
            )
          })}
        </div>
        <form
          className="cl-folder-picker-new"
          onSubmit={e => {
            e.preventDefault()
            addFolder()
          }}
        >
          <input
            className="form-control form-control-sm"
            placeholder="New folder here…"
            aria-label="New folder name"
            value={newName}
            onChange={e => setNewName(e.target.value)}
          />
          <OLButton
            type="submit"
            size="sm"
            variant="secondary"
            disabled={!newName.trim()}
          >
            Create
          </OLButton>
        </form>
      </OLModalBody>
      <OLModalFooter>
        <OLButton variant="secondary" onClick={onHide}>
          Cancel
        </OLButton>
        <OLButton
          variant="primary"
          onClick={submit}
          disabled={busy || selected === currentFolderId}
          isLoading={busy}
        >
          Move here
        </OLButton>
      </OLModalFooter>
    </OLModal>
  )
}

export function ConfirmModal({
  show,
  title,
  body,
  confirmLabel,
  danger = false,
  onHide,
  onConfirm,
}: {
  show: boolean
  title: string
  body: React.ReactNode
  confirmLabel: string
  danger?: boolean
  onHide: () => void
  onConfirm: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (show) setError(null)
  }, [show])
  return (
    <OLModal show={show} onHide={onHide} size="sm">
      <OLModalHeader>
        <OLModalTitle>{title}</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        {error && <Notification type="error" content={error} />}
        {body}
      </OLModalBody>
      <OLModalFooter>
        <OLButton variant="secondary" onClick={onHide}>
          Cancel
        </OLButton>
        <OLButton
          variant={danger ? 'danger' : 'primary'}
          isLoading={busy}
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              await onConfirm()
              onHide()
            } catch (e: any) {
              setError(e?.data?.message ?? e?.message ?? 'Something went wrong')
            } finally {
              setBusy(false)
            }
          }}
        >
          {confirmLabel}
        </OLButton>
      </OLModalFooter>
    </OLModal>
  )
}
