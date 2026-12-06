// Cloudleaf dashboard sidebar: All / Recent / nested Folders / Archived / Trash, Settings at the bottom.
// Projects dragged from the table can be dropped on a folder (or on "All projects" = no folder);
// folders can be dragged onto other folders (or the "Folders" header = top level).
import {
  DragEvent,
  ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import classNames from 'classnames'
import {
  Archive,
  CaretDown,
  CaretRight,
  Clock,
  DotsThree,
  Folder,
  FolderOpen,
  FolderPlus,
  Gear,
  Stack,
  Trash,
} from '@phosphor-icons/react'
import {
  CloudleafFolder,
  DashboardView,
  PROJECT_DRAG_TYPE,
  useCloudleafFolders,
} from './folders-context'
import { ConfirmModal, FolderPickerModal } from './folder-modals'
import { useProjectListContext } from '../../context/project-list-context'
import ThemeToggle from '../sidebar/theme-toggle'
import SettingsOverlay from './settings-overlay'

const FOLDER_DRAG_TYPE = 'application/x-cloudleaf-folder'
const EXPANDED_KEY = 'cloudleaf.dashboard.expandedFolders'

function readExpanded(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY) || '[]'))
  } catch {
    return new Set()
  }
}

function dragProjectIds(e: DragEvent): string[] | null {
  const raw = e.dataTransfer.getData(PROJECT_DRAG_TYPE)
  if (!raw) return null
  try {
    const ids = JSON.parse(raw)
    return Array.isArray(ids) ? ids : null
  } catch {
    return null
  }
}

const hasType = (e: DragEvent, type: string) =>
  Array.from(e.dataTransfer.types).includes(type)

function NavItem({
  active,
  icon,
  label,
  count,
  onClick,
  onDropProjects,
  testId,
  dropFolder,
}: {
  active: boolean
  icon: ReactNode
  label: string
  count?: number
  onClick: () => void
  onDropProjects?: (ids: string[]) => void
  testId?: string
  /** OS-file dropzone target (dropzone.tsx): folder id, '' = top level */
  dropFolder?: string
}) {
  const [over, setOver] = useState(false)
  return (
    <button
      type="button"
      data-testid={testId}
      data-cl-drop-folder={dropFolder}
      className={classNames('cl-nav-item', { active, 'drop-over': over })}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
      onDragOver={
        onDropProjects
          ? e => {
              if (hasType(e, PROJECT_DRAG_TYPE)) {
                e.preventDefault()
                e.dataTransfer.dropEffect = 'move'
                setOver(true)
              }
            }
          : undefined
      }
      onDragLeave={() => setOver(false)}
      onDrop={
        onDropProjects
          ? e => {
              setOver(false)
              const ids = dragProjectIds(e)
              if (ids) {
                e.preventDefault()
                onDropProjects(ids)
              }
            }
          : undefined
      }
    >
      <span className="cl-nav-icon">{icon}</span>
      <span className="cl-nav-label">{label}</span>
      {count !== undefined && <span className="cl-nav-count">{count}</span>}
    </button>
  )
}

function InlineNameInput({
  initial,
  placeholder,
  depth,
  onSubmit,
  onCancel,
}: {
  initial: string
  placeholder: string
  depth: number
  onSubmit: (name: string) => Promise<void>
  onCancel: () => void
}) {
  const [value, setValue] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])
  const submit = async () => {
    const name = value.trim()
    if (!name || name === initial) return onCancel()
    setBusy(true)
    try {
      await onSubmit(name)
    } catch (e: any) {
      setError(e?.data?.message ?? 'Could not save')
      setBusy(false)
      ref.current?.focus()
    }
  }
  return (
    <div
      className="cl-folder-edit"
      style={{ paddingLeft: `${8 + depth * 16 + 18}px` }}
    >
      <input
        ref={ref}
        className={classNames('form-control form-control-sm', {
          'is-invalid': !!error,
        })}
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        disabled={busy}
        maxLength={150}
        onChange={e => {
          setValue(e.target.value)
          setError(null)
        }}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            e.preventDefault()
            submit()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          }
        }}
        onBlur={() => {
          if (!busy && !error) submit()
        }}
      />
      {error && <div className="cl-folder-edit-error">{error}</div>}
    </div>
  )
}

function FolderMenu({
  onNewSubfolder,
  onRename,
  onMove,
  onDelete,
  name,
}: {
  onNewSubfolder: () => void
  onRename: () => void
  onMove: () => void
  onDelete: () => void
  name: string
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', esc)
    }
  }, [open])
  const item = (label: string, fn: () => void, danger = false) => (
    <button
      type="button"
      role="menuitem"
      className={classNames('cl-menu-item', { danger })}
      onClick={e => {
        e.stopPropagation()
        setOpen(false)
        fn()
      }}
    >
      {label}
    </button>
  )
  return (
    <div className="cl-folder-menu" ref={ref}>
      <button
        type="button"
        className="cl-folder-menu-toggle"
        aria-label={`Folder actions for ${name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={e => {
          e.stopPropagation()
          setOpen(o => !o)
        }}
      >
        <DotsThree size={18} weight="bold" />
      </button>
      {open && (
        <div className="cl-menu" role="menu">
          {item('New subfolder', onNewSubfolder)}
          {item('Rename', onRename)}
          {item('Move to…', onMove)}
          {item('Delete', onDelete, true)}
        </div>
      )}
    </div>
  )
}

function FolderNode({
  folder,
  depth,
  expanded,
  toggle,
  editing,
  setEditing,
  setMoving,
  setDeleting,
}: {
  folder: CloudleafFolder
  depth: number
  expanded: Set<string>
  toggle: (id: string, open?: boolean) => void
  editing: { mode: 'rename' | 'create'; id: string | null } | null
  setEditing: (e: { mode: 'rename' | 'create'; id: string | null } | null) => void
  setMoving: (f: CloudleafFolder) => void
  setDeleting: (f: CloudleafFolder) => void
}) {
  const {
    view,
    setView,
    childrenOf,
    projectCount,
    moveProjects,
    updateFolder,
    createFolder,
  } = useCloudleafFolders()
  const [over, setOver] = useState(false)
  const kids = childrenOf(folder.id)
  const isOpen = expanded.has(folder.id)
  const active = view.kind === 'folder' && view.folderId === folder.id
  const renaming = editing?.mode === 'rename' && editing.id === folder.id
  const creatingHere = editing?.mode === 'create' && editing.id === folder.id

  const onDragOver = (e: DragEvent) => {
    if (hasType(e, PROJECT_DRAG_TYPE) || hasType(e, FOLDER_DRAG_TYPE)) {
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'move'
      setOver(true)
    }
  }
  const onDrop = async (e: DragEvent) => {
    setOver(false)
    const ids = dragProjectIds(e)
    if (ids) {
      e.preventDefault()
      e.stopPropagation()
      await moveProjects(ids, folder.id)
      return
    }
    const fid = e.dataTransfer.getData(FOLDER_DRAG_TYPE)
    if (fid && fid !== folder.id) {
      e.preventDefault()
      e.stopPropagation()
      try {
        await updateFolder(fid, { parentId: folder.id })
        toggle(folder.id, true)
      } catch (err: any) {
        window.alert(err?.data?.message ?? 'Could not move the folder')
      }
    }
  }

  return (
    <li role="treeitem" aria-expanded={kids.length ? isOpen : undefined} aria-selected={active}>
      {renaming ? (
        <InlineNameInput
          initial={folder.name}
          placeholder="Folder name"
          depth={depth}
          onSubmit={async name => {
            await updateFolder(folder.id, { name })
            setEditing(null)
          }}
          onCancel={() => setEditing(null)}
        />
      ) : (
        <div
          className={classNames('cl-folder-row', {
            active,
            'drop-over': over,
          })}
          style={{ paddingLeft: `${8 + depth * 16}px` }}
          data-cl-drop-folder={folder.id} // OS-file dropzone target (dropzone.tsx)
          draggable
          onDragStart={e => {
            e.dataTransfer.setData(FOLDER_DRAG_TYPE, folder.id)
            e.dataTransfer.effectAllowed = 'move'
          }}
          onDragOver={onDragOver}
          onDragLeave={() => setOver(false)}
          onDrop={onDrop}
        >
          <button
            type="button"
            className={classNames('cl-folder-caret', {
              invisible: kids.length === 0,
            })}
            aria-label={isOpen ? `Collapse ${folder.name}` : `Expand ${folder.name}`}
            tabIndex={kids.length ? 0 : -1}
            onClick={() => toggle(folder.id)}
          >
            {isOpen ? <CaretDown size={12} /> : <CaretRight size={12} />}
          </button>
          <button
            type="button"
            className="cl-folder-name"
            onClick={() => setView({ kind: 'folder', folderId: folder.id })}
            aria-current={active ? 'page' : undefined}
            title={folder.name}
          >
            {active || over ? (
              <FolderOpen size={18} weight="duotone" />
            ) : (
              <Folder size={18} weight="duotone" />
            )}
            <span className="cl-nav-label">{folder.name}</span>
            <span className="cl-nav-count">{projectCount(folder.id) || ''}</span>
          </button>
          <FolderMenu
            name={folder.name}
            onNewSubfolder={() => {
              toggle(folder.id, true)
              setEditing({ mode: 'create', id: folder.id })
            }}
            onRename={() => setEditing({ mode: 'rename', id: folder.id })}
            onMove={() => setMoving(folder)}
            onDelete={() => setDeleting(folder)}
          />
        </div>
      )}
      {(isOpen || creatingHere) && (kids.length > 0 || creatingHere) && (
        <ul role="group" className="cl-folder-list">
          {kids.map(k => (
            <FolderNode
              key={k.id}
              folder={k}
              depth={depth + 1}
              expanded={expanded}
              toggle={toggle}
              editing={editing}
              setEditing={setEditing}
              setMoving={setMoving}
              setDeleting={setDeleting}
            />
          ))}
          {creatingHere && (
            <li>
              <InlineNameInput
                initial=""
                placeholder="New folder name"
                depth={depth + 1}
                onSubmit={async name => {
                  const f = await createFolder(name, folder.id)
                  setEditing(null)
                  setView({ kind: 'folder', folderId: f.id })
                }}
                onCancel={() => setEditing(null)}
              />
            </li>
          )}
        </ul>
      )}
    </li>
  )
}

export default function CloudleafSidebar() {
  const {
    view,
    setView,
    childrenOf,
    folders,
    createFolder,
    updateFolder,
    deleteFolder,
    moveProjects,
    pathOf,
  } = useCloudleafFolders()
  const { loadedProjects } = useProjectListContext()
  const [expanded, setExpanded] = useState<Set<string>>(readExpanded)
  const [editing, setEditing] = useState<{
    mode: 'rename' | 'create'
    id: string | null
  } | null>(null)
  const [moving, setMoving] = useState<CloudleafFolder | null>(null)
  const [deleting, setDeleting] = useState<CloudleafFolder | null>(null)
  const [headerOver, setHeaderOver] = useState(false)

  // expand the ancestors of the selected folder
  useEffect(() => {
    if (view.kind !== 'folder') return
    const ancestors = pathOf(view.folderId).slice(0, -1)
    if (ancestors.some(a => !expanded.has(a.id))) {
      setExpanded(prev => {
        const next = new Set(prev)
        ancestors.forEach(a => next.add(a.id))
        return next
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, folders])

  useEffect(() => {
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded]))
    } catch {}
  }, [expanded])

  const toggle = useCallback((id: string, open?: boolean) => {
    setExpanded(prev => {
      const next = new Set(prev)
      const want = open ?? !next.has(id)
      if (want) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const live = loadedProjects.filter(p => !p.archived && !p.trashed)
  const counts = {
    all: live.length,
    archived: loadedProjects.filter(p => p.archived).length,
    trashed: loadedProjects.filter(p => p.trashed && !p.archived).length,
  }
  const is = (kind: DashboardView['kind']) => view.kind === kind

  const descendants = (id: string) => {
    const out = new Set<string>([id])
    const walk = (fid: string) =>
      folders.filter(f => f.parentId === fid).forEach(f => {
        out.add(f.id)
        walk(f.id)
      })
    walk(id)
    return out
  }

  const topLevel = childrenOf(null)

  return (
    <aside className="cl-sidebar" aria-label="Projects navigation">
      <nav className="cl-sidebar-scroll">
        <NavItem
          testId="cl-nav-all"
          dropFolder=""
          active={is('all')}
          icon={<Stack size={18} />}
          label="All projects"
          count={counts.all}
          onClick={() => setView({ kind: 'all' })}
          onDropProjects={ids => moveProjects(ids, null)}
        />
        <NavItem
          testId="cl-nav-recent"
          active={is('recent')}
          icon={<Clock size={18} />}
          label="Recent"
          onClick={() => setView({ kind: 'recent' })}
        />

        <div
          className={classNames('cl-sidebar-section', {
            'drop-over': headerOver,
          })}
          onDragOver={e => {
            if (hasType(e, FOLDER_DRAG_TYPE)) {
              e.preventDefault()
              setHeaderOver(true)
            }
          }}
          onDragLeave={() => setHeaderOver(false)}
          onDrop={async e => {
            setHeaderOver(false)
            const fid = e.dataTransfer.getData(FOLDER_DRAG_TYPE)
            if (fid) {
              e.preventDefault()
              await updateFolder(fid, { parentId: null }).catch(err =>
                window.alert(err?.data?.message ?? 'Could not move the folder')
              )
            }
          }}
        >
          <span>Folders</span>
          <button
            type="button"
            className="cl-icon-btn"
            aria-label="New folder"
            title="New folder"
            onClick={() => setEditing({ mode: 'create', id: null })}
          >
            <FolderPlus size={18} />
          </button>
        </div>
        <ul role="tree" aria-label="Folders" className="cl-folder-list">
          {topLevel.map(f => (
            <FolderNode
              key={f.id}
              folder={f}
              depth={0}
              expanded={expanded}
              toggle={toggle}
              editing={editing}
              setEditing={setEditing}
              setMoving={setMoving}
              setDeleting={setDeleting}
            />
          ))}
          {editing?.mode === 'create' && editing.id === null && (
            <li>
              <InlineNameInput
                initial=""
                placeholder="New folder name"
                depth={0}
                onSubmit={async name => {
                  const f = await createFolder(name, null)
                  setEditing(null)
                  setView({ kind: 'folder', folderId: f.id })
                }}
                onCancel={() => setEditing(null)}
              />
            </li>
          )}
        </ul>
        {topLevel.length === 0 && editing === null && (
          <button
            type="button"
            className="cl-folder-empty"
            onClick={() => setEditing({ mode: 'create', id: null })}
          >
            Create a folder to organise projects. Drag projects onto it.
          </button>
        )}

        <div className="cl-sidebar-divider" />
        <NavItem
          testId="cl-nav-archived"
          active={is('archived')}
          icon={<Archive size={18} />}
          label="Archived"
          count={counts.archived || undefined}
          onClick={() => setView({ kind: 'archived' })}
        />
        <NavItem
          testId="cl-nav-trash"
          active={is('trashed')}
          icon={<Trash size={18} />}
          label="Trash"
          count={counts.trashed || undefined}
          onClick={() => setView({ kind: 'trashed' })}
        />
      </nav>

      <div className="cl-sidebar-bottom">
        <a className="cl-nav-item cl-settings-link" href="/settings" title="Settings (⌘,)">
          <span className="cl-nav-icon">
            <Gear size={18} />
          </span>
          <span className="cl-nav-label">Settings</span>
        </a>
        <div className="cl-theme-toggle">
          <ThemeToggle />
        </div>
      </div>

      <SettingsOverlay />

      <FolderPickerModal
        show={!!moving}
        title={moving ? `Move “${moving.name}” to…` : ''}
        currentFolderId={moving?.parentId ?? null}
        disabledIds={moving ? descendants(moving.id) : undefined}
        onHide={() => setMoving(null)}
        onPick={async parentId => {
          if (moving) {
            await updateFolder(moving.id, { parentId })
            if (parentId) toggle(parentId, true)
          }
        }}
      />
      <ConfirmModal
        show={!!deleting}
        title="Delete folder"
        danger
        confirmLabel="Delete folder"
        body={
          deleting && (
            <p>
              Delete <strong>{deleting.name}</strong>
              {childrenOf(deleting.id).length > 0 && ' and its subfolders'}?
              Projects inside are not deleted: they move to{' '}
              {deleting.parentId
                ? `“${folders.find(f => f.id === deleting.parentId)?.name}”`
                : 'the top level'}
              .
            </p>
          )
        }
        onHide={() => setDeleting(null)}
        onConfirm={async () => {
          if (deleting) {
            if (view.kind === 'folder' && descendants(deleting.id).has(view.folderId)) {
              setView(
                deleting.parentId
                  ? { kind: 'folder', folderId: deleting.parentId }
                  : { kind: 'all' }
              )
            }
            await deleteFolder(deleting.id)
          }
        }}
      />
    </aside>
  )
}
