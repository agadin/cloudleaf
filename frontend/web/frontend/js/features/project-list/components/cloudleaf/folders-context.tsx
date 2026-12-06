// Cloudleaf dashboard: nested project folders + "Recent" scope.
// Backend: worker/src/api/routes/folders.ts (/api/cloudleaf/folders*).
import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { deleteJSON, getJSON, postJSON } from '@/infrastructure/fetch-json'
import { debugConsole } from '@/utils/debugging'
import { useProjectListContext } from '../../context/project-list-context'
import { Project } from '../../../../../../types/project/dashboard/api'

export type CloudleafFolder = {
  id: string
  name: string
  parentId: string | null
  created: string
}

/** What the main table shows. Trash / Archived are Overleaf filters (`filter`), not scopes. */
export type DashboardView =
  | { kind: 'all' }
  | { kind: 'recent' }
  | { kind: 'folder'; folderId: string }
  | { kind: 'archived' }
  | { kind: 'trashed' }

export const RECENT_LIMIT = 15

type FoldersContextValue = {
  folders: CloudleafFolder[]
  assignments: Record<string, string>
  loaded: boolean
  view: DashboardView
  setView: (view: DashboardView) => void
  childrenOf: (parentId: string | null) => CloudleafFolder[]
  pathOf: (folderId: string) => CloudleafFolder[]
  projectCount: (folderId: string) => number
  createFolder: (
    name: string,
    parentId: string | null
  ) => Promise<CloudleafFolder>
  updateFolder: (
    id: string,
    patch: { name?: string; parentId?: string | null }
  ) => Promise<void>
  deleteFolder: (id: string) => Promise<void>
  moveProjects: (projectIds: string[], folderId: string | null) => Promise<void>
}

const FoldersContext = createContext<FoldersContextValue | undefined>(undefined)

function readViewFromUrl(): DashboardView {
  const params = new URLSearchParams(window.location.search)
  const folder = params.get('folder')
  if (folder && /^[0-9a-f]{24}$/.test(folder)) {
    return { kind: 'folder', folderId: folder }
  }
  if (params.get('view') === 'recent') return { kind: 'recent' }
  if (window.location.pathname.endsWith('/archived')) return { kind: 'archived' }
  if (window.location.pathname.endsWith('/trashed')) return { kind: 'trashed' }
  return { kind: 'all' }
}

function urlForView(view: DashboardView) {
  switch (view.kind) {
    case 'recent':
      return '/project?view=recent'
    case 'folder':
      return `/project?folder=${view.folderId}`
    case 'archived':
      return '/project/archived'
    case 'trashed':
      return '/project/trashed'
    default:
      return '/project'
  }
}

export function CloudleafFoldersProvider({
  children,
}: {
  children: ReactNode
}) {
  const {
    selectFilter,
    filter,
    setCloudleafScope,
    selectOrUnselectAllProjects,
    loadedProjects,
  } = useProjectListContext()
  const [folders, setFolders] = useState<CloudleafFolder[]>([])
  const [assignments, setAssignments] = useState<Record<string, string>>({})
  const [loaded, setLoaded] = useState(false)
  const [view, setViewState] = useState<DashboardView>(readViewFromUrl)
  // true while a user-initiated view change still needs its history entry
  const pushPending = useRef(false)
  // true while handling back/forward: Overleaf's own popstate handler sets `filter` from the path
  const fromPopState = useRef(false)

  useEffect(() => {
    getJSON<{
      folders: CloudleafFolder[]
      assignments: Record<string, string>
    }>('/api/cloudleaf/folders')
      .then(data => {
        setFolders(data.folders)
        setAssignments(data.assignments)
      })
      .catch(debugConsole.error)
      .finally(() => setLoaded(true))
  }, [])

  // keep Overleaf's filter in sync with the view, and narrow with a scope
  useEffect(() => {
    const wanted =
      view.kind === 'archived'
        ? 'archived'
        : view.kind === 'trashed'
          ? 'trashed'
          : 'all'
    let pushed = false
    if (filter !== wanted && !fromPopState.current) {
      selectFilter(wanted) // pushes a history entry itself
      pushed = pushPending.current
    }
    if (view.kind === 'folder') {
      const id = view.folderId
      setCloudleafScope(projects =>
        projects.filter(p => assignments[p.id] === id)
      )
    } else if (view.kind === 'recent') {
      setCloudleafScope(projects =>
        [...projects]
          .sort((a, b) => (a.lastUpdated < b.lastUpdated ? 1 : -1))
          .slice(0, RECENT_LIMIT)
      )
    } else {
      setCloudleafScope(null)
    }
    // selectFilter rewrites the URL; restore ours (one history entry per user navigation)
    const url = urlForView(view)
    if (window.location.pathname + window.location.search !== url) {
      if (pushPending.current && !pushed) {
        window.history.pushState(null, '', url)
      } else {
        window.history.replaceState(null, '', url)
      }
    }
    pushPending.current = false
    fromPopState.current = false
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, assignments])

  // a folder that no longer exists → All
  useEffect(() => {
    if (
      loaded &&
      view.kind === 'folder' &&
      !folders.some(f => f.id === view.folderId)
    ) {
      setViewState({ kind: 'all' })
    }
  }, [loaded, folders, view])

  useEffect(() => {
    const onPop = () => {
      fromPopState.current = true
      pushPending.current = false
      setViewState(readViewFromUrl())
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const setView = useCallback(
    (next: DashboardView) => {
      selectOrUnselectAllProjects(false)
      pushPending.current = true
      setViewState(next)
    },
    [selectOrUnselectAllProjects]
  )

  const childrenOf = useCallback(
    (parentId: string | null) =>
      folders
        .filter(f => f.parentId === parentId)
        .sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
        ),
    [folders]
  )

  const pathOf = useCallback(
    (folderId: string) => {
      const out: CloudleafFolder[] = []
      let cur = folders.find(f => f.id === folderId)
      let guard = 0
      while (cur && guard++ < 64) {
        out.unshift(cur)
        const parentId: string | null = cur.parentId
        cur = parentId ? folders.find(f => f.id === parentId) : undefined
      }
      return out
    },
    [folders]
  )

  const liveProjectIds = useMemo(
    () =>
      new Set(
        loadedProjects
          .filter((p: Project) => !p.archived && !p.trashed)
          .map((p: Project) => p.id)
      ),
    [loadedProjects]
  )

  const projectCount = useCallback(
    (folderId: string) =>
      Object.entries(assignments).filter(
        ([pid, fid]) => fid === folderId && liveProjectIds.has(pid)
      ).length,
    [assignments, liveProjectIds]
  )

  const createFolder = useCallback(
    async (name: string, parentId: string | null) => {
      const folder = await postJSON<CloudleafFolder>('/api/cloudleaf/folders', {
        body: { name, parentId },
      })
      setFolders(fs => [...fs, folder])
      return folder
    },
    []
  )

  const updateFolder = useCallback(
    async (id: string, patch: { name?: string; parentId?: string | null }) => {
      const folder = await postJSON<CloudleafFolder>(
        `/api/cloudleaf/folders/${id}`,
        { body: patch }
      )
      setFolders(fs => fs.map(f => (f.id === id ? folder : f)))
    },
    []
  )

  const deleteFolder = useCallback(
    async (id: string) => {
      await deleteJSON(`/api/cloudleaf/folders/${id}`)
      const doomed = new Set<string>()
      const walk = (fid: string) => {
        doomed.add(fid)
        folders.filter(f => f.parentId === fid).forEach(f => walk(f.id))
      }
      walk(id)
      const parentId = folders.find(f => f.id === id)?.parentId ?? null
      setFolders(fs => fs.filter(f => !doomed.has(f.id)))
      setAssignments(as => {
        const next: Record<string, string> = {}
        for (const [pid, fid] of Object.entries(as)) {
          if (!doomed.has(fid)) next[pid] = fid
          else if (parentId) next[pid] = parentId
        }
        return next
      })
    },
    [folders]
  )

  const moveProjects = useCallback(
    async (projectIds: string[], folderId: string | null) => {
      if (!projectIds.length) return
      await postJSON('/api/cloudleaf/folders/move-projects', {
        body: { projectIds, folderId },
      })
      setAssignments(as => {
        const next = { ...as }
        for (const pid of projectIds) {
          if (folderId) next[pid] = folderId
          else delete next[pid]
        }
        return next
      })
    },
    []
  )

  const value = useMemo<FoldersContextValue>(
    () => ({
      folders,
      assignments,
      loaded,
      view,
      setView,
      childrenOf,
      pathOf,
      projectCount,
      createFolder,
      updateFolder,
      deleteFolder,
      moveProjects,
    }),
    [
      folders,
      assignments,
      loaded,
      view,
      setView,
      childrenOf,
      pathOf,
      projectCount,
      createFolder,
      updateFolder,
      deleteFolder,
      moveProjects,
    ]
  )

  return (
    <FoldersContext.Provider value={value}>{children}</FoldersContext.Provider>
  )
}

export function useCloudleafFolders() {
  const ctx = useContext(FoldersContext)
  if (!ctx) {
    throw new Error('useCloudleafFolders is only available in the dashboard')
  }
  return ctx
}

/** Like useCloudleafFolders, but null outside the provider (shared table components). */
export function useOptionalCloudleafFolders() {
  return useContext(FoldersContext) ?? null
}

/** Drag-and-drop payload type for projects dragged from the table onto folders. */
export const PROJECT_DRAG_TYPE = 'application/x-cloudleaf-projects'
