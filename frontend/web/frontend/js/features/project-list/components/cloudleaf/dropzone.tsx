// Cloudleaf dashboard dropzone: drop OS files anywhere on /project.
//   .zip            → new project (zip-import.ts: server import ≤ 20 MB, else unzipped in the browser)
//   folder          → new project named after the folder, whole tree (ignore rules: dropzone-collect)
//   loose files     → on a project row: uploaded into that project's root (overwrite prompt like the
//                     editor's file tree); elsewhere: "Create a new project from these N files"
// Target folder: the sidebar folder under the pointer, else the folder being viewed.
// Only OS file drags (dataTransfer.types has "Files") are handled; in-page drags (projects/folders
// onto sidebar folders) never show the overlay. Disabled while a modal is open (the upload modal's
// own Uppy dropzone keeps working). Keyboard path: DropzoneUploadMenu in the top bar.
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
import {
  CheckCircle,
  FileArrowUp,
  FileZip,
  Folder,
  FolderSimplePlus,
  UploadSimple,
  WarningCircle,
  X,
} from '@phosphor-icons/react'
import getMeta from '@/utils/meta'
import { getJSON } from '@/infrastructure/fetch-json'
import {
  OLModal,
  OLModalBody,
  OLModalFooter,
  OLModalHeader,
  OLModalTitle,
} from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import {
  OLDropdown,
  OLDropdownItem,
  OLDropdownMenu,
  OLDropdownToggle,
} from '@/shared/components/ol/ol-dropdown-menu'
import { useProjectListContext } from '../../context/project-list-context'
import { Project } from '../../../../../../types/project/dashboard/api'
import {
  importFilesAsProject,
  importZip,
  ImportError,
  type ImportItem,
  type ImportProgress,
  MAX_PROJECT_ZIP_SIZE,
  projectNameOf,
  type SkippedFile,
  uploadProjectFile,
} from '../../cloudleaf/zip-import'
import { useCloudleafFolders } from './folders-context'
import {
  dragCarriesZip,
  type DropSource,
  ignoredFilePath,
  isFileDrag,
  resolveDropSources,
  snapshotDataTransfer,
  sourcesFromInputFiles,
  suggestProjectName,
} from './dropzone-collect'

// ------------------------------------------------------------------ types

/** Where a drop lands. folderId null = top level ("All projects"). */
export type DropTarget =
  | { kind: 'row'; projectId: string; projectName: string }
  | { kind: 'folder'; folderId: string | null; label: string }
  | { kind: 'page'; folderId: string | null; label: string }
type PageTarget = Extract<DropTarget, { kind: 'page' }>

type TaskStatus = 'queued' | 'running' | 'done' | 'partial' | 'error' | 'cancelled'

type Task = {
  id: number
  icon: 'zip' | 'folder' | 'files'
  title: string
  status: TaskStatus
  progress: ImportProgress | null
  message?: string
  /** files that were not imported/uploaded (partial success or an error listing) */
  problems?: SkippedFile[]
  /** project to open once done */
  projectId?: string
  controller: AbortController
}

type FilesPrompt = {
  files: File[]
  ignored: string[]
  folderId: string | null
  name: string
}

type ConflictPrompt = {
  projectId: string
  projectName: string
  items: Array<ImportItem & { file: File }>
  overwrite: string[]
  blocked: string[]
  skipped: SkippedFile[]
}

const MAX_FILE_SIZE = () => getMeta('ol-ExposedSettings').maxUploadSize

const formatSize = (n: number) =>
  n >= 1024 * 1024 * 1024
    ? `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`
    : n >= 1024 * 1024
      ? `${(n / 1024 / 1024).toFixed(1)} MB`
      : `${Math.max(1, Math.round(n / 1024))} KB`

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Skipped on purpose (system/build files, hidden folders): listed, but not a failure. */
const isIgnored = (p: SkippedFile) => p.reason.startsWith('ignored')
/** " · 3 ignored" style suffix + whether anything really failed. */
function tally(problems: SkippedFile[]) {
  const failed = problems.filter(p => !isIgnored(p)).length
  const ignored = problems.length - failed
  return { failed, ignored, note: ignored ? ` · ${ignored} ignored` : '' }
}

// ------------------------------------------------------------------ context (keyboard menu)

type DropzoneContextValue = {
  ingest: (sources: DropSource[], target: DropTarget) => void
  defaultTarget: () => PageTarget
}
const DropzoneContext = createContext<DropzoneContextValue | null>(null)

// ------------------------------------------------------------------ target resolution

function modalOpen() {
  return Boolean(document.querySelector('.modal.show, .modal-backdrop'))
}

/** Project id of a table row (its name cell links to /project/:id). */
function rowProjectId(tr: Element): string | null {
  const href = tr
    .querySelector('td.dash-cell-name a[href^="/project/"]')
    ?.getAttribute('href')
  const m = href?.match(/^\/project\/([0-9a-f]{24})$/)
  return m ? m[1] : null
}

// ------------------------------------------------------------------ provider

export function CloudleafDropzone({ children }: { children: ReactNode }) {
  const {
    loadedProjects,
    addClonedProjectToViewData,
    updateProjectViewData,
  } = useProjectListContext()
  const { view, folders, moveProjects } = useCloudleafFolders()

  const [drag, setDrag] = useState<{
    target: DropTarget
    rect: { top: number; left: number; width: number; height: number } | null
  } | null>(null)
  const [tasks, setTasks] = useState<Task[]>([])
  const [filesPrompt, setFilesPrompt] = useState<FilesPrompt | null>(null)
  const [conflictPrompt, setConflictPrompt] = useState<ConflictPrompt | null>(null)
  const [announcement, setAnnouncement] = useState('')

  // latest values for the window listeners
  const live = useRef({ loadedProjects, view, folders })
  live.current = { loadedProjects, view, folders }

  const announce = useCallback((text: string) => {
    // re-set so the same text is announced again
    setAnnouncement('')
    window.setTimeout(() => setAnnouncement(text), 30)
  }, [])

  const folderName = useCallback(
    (id: string | null) =>
      id
        ? (live.current.folders.find(f => f.id === id)?.name ?? 'folder')
        : 'All projects',
    []
  )

  const defaultTarget = useCallback((): PageTarget => {
    const v = live.current.view
    const folderId = v.kind === 'folder' ? v.folderId : null
    return { kind: 'page', folderId, label: folderName(folderId) }
  }, [folderName])

  const resolveTarget = useCallback(
    (el: EventTarget | null, carriesZip: boolean) => {
      const node = el instanceof Element ? el : null
      const folderEl = node?.closest<HTMLElement>('[data-cl-drop-folder]')
      if (folderEl) {
        const folderId = folderEl.dataset.clDropFolder || null
        return {
          target: { kind: 'folder', folderId, label: folderName(folderId) } as DropTarget,
          el: folderEl as Element,
        }
      }
      const tr = node?.closest('.cl-table tbody tr')
      const v = live.current.view
      if (tr && !carriesZip && v.kind !== 'trashed') {
        const id = rowProjectId(tr)
        const project = id
          ? live.current.loadedProjects.find((p: Project) => p.id === id)
          : undefined
        if (
          project &&
          (project.accessLevel === 'owner' ||
            project.accessLevel === 'readAndWrite')
        ) {
          return {
            target: {
              kind: 'row',
              projectId: project.id,
              projectName: project.name,
            } as DropTarget,
            el: tr,
          }
        }
      }
      return { target: defaultTarget(), el: null }
    },
    [defaultTarget, folderName]
  )

  // ---------------------------------------------------------------- tasks

  const queue = useRef<Promise<void>>(Promise.resolve())
  const nextId = useRef(1)

  const patchTask = useCallback((id: number, patch: Partial<Task>) => {
    setTasks(ts => ts.map(t => (t.id === id ? { ...t, ...patch } : t)))
  }, [])

  /** Runs `work` after the previous uploads (one at a time, so big imports don't compete). */
  const enqueue = useCallback(
    (
      init: Pick<Task, 'icon' | 'title'>,
      work: (task: Task, progress: (p: ImportProgress) => void) => Promise<void>
    ) => {
      const task: Task = {
        ...init,
        id: nextId.current++,
        status: 'queued',
        progress: null,
        controller: new AbortController(),
      }
      setTasks(ts => [...ts, task])
      queue.current = queue.current.then(async () => {
        if (task.controller.signal.aborted) return
        patchTask(task.id, { status: 'running' })
        let last = 0
        const progress = (p: ImportProgress) => {
          // throttle re-renders to ~10/s
          const now = Date.now()
          if (now - last > 100 || p.phase === 'finishing') {
            last = now
            patchTask(task.id, { progress: p })
          }
        }
        try {
          await work(task, progress)
        } catch (err: any) {
          if (task.controller.signal.aborted) {
            const message = err?.cancelMessage ?? 'Cancelled'
            patchTask(task.id, { status: 'cancelled', message })
            announce(`${task.title}: ${message}`)
          } else {
            const message =
              err instanceof ImportError || err instanceof Error
                ? err.message
                : 'Upload failed'
            patchTask(task.id, { status: 'error', message })
            announce(`${task.title}: failed. ${message}`)
          }
        }
      })
      return task
    },
    [announce, patchTask]
  )

  const cancelTask = useCallback(
    (task: Task) => {
      task.controller.abort()
      if (task.status === 'queued') {
        patchTask(task.id, { status: 'cancelled', message: 'Cancelled' })
      }
    },
    [patchTask]
  )

  /** Put a freshly created project into the table (and the folder). */
  const addProject = useCallback(
    async (projectId: string, name: string, folderId: string | null) => {
      const user = getMeta('ol-user') as any
      addClonedProjectToViewData({
        project_id: projectId,
        name,
        lastUpdated: new Date().toISOString(),
        owner: {
          _id: user?.id ?? getMeta('ol-user_id'),
          email: user?.email ?? '',
          first_name: user?.first_name ?? '',
          last_name: user?.last_name ?? '',
        },
      })
      if (folderId) await moveProjects([projectId], folderId)
    },
    [addClonedProjectToViewData, moveProjects]
  )

  const finishProject = useCallback(
    (
      task: Task,
      name: string,
      result: { projectId: string; skipped: SkippedFile[] },
      extraProblems: SkippedFile[],
      folderId: string | null
    ) => {
      const problems = [...extraProblems, ...result.skipped]
      const where = folderId ? ` in “${folderName(folderId)}”` : ''
      const { failed, note } = tally(problems)
      patchTask(task.id, {
        status: failed ? 'partial' : 'done',
        projectId: result.projectId,
        problems,
        message: failed
          ? `Project created${where}; ${plural(failed, 'file')} not imported${note}`
          : `Project created${where}${note}`,
      })
      announce(
        `Project “${name}” created${where}${failed ? `, ${plural(failed, 'file')} not imported` : ''}`
      )
    },
    [announce, folderName, patchTask]
  )

  const createFromZip = useCallback(
    (file: File, folderId: string | null) => {
      const name = projectNameOf(file.name)
      if (file.size > MAX_PROJECT_ZIP_SIZE) {
        const task = enqueue({ icon: 'zip', title: file.name }, async () => {
          throw new ImportError(
            `${formatSize(file.size)} is too big (the limit is ${formatSize(MAX_PROJECT_ZIP_SIZE)})`
          )
        })
        return task
      }
      return enqueue({ icon: 'zip', title: file.name }, async (task, progress) => {
        const result = await importZip(file, file.name, {
          csrfToken: getMeta('ol-csrfToken'),
          maxFileSize: MAX_FILE_SIZE(),
          timeout: getMeta('ol-ExposedSettings').projectUploadTimeout,
          onProgress: progress,
          signal: task.controller.signal,
        })
        await addProject(result.projectId, name, folderId)
        finishProject(task, name, result, [], folderId)
      })
    },
    [addProject, enqueue, finishProject]
  )

  const createFromFiles = useCallback(
    (
      name: string,
      icon: 'folder' | 'files',
      files: Array<{ path: string; file: File }>,
      problems: SkippedFile[],
      folderId: string | null
    ) =>
      enqueue({ icon, title: name }, async (task, progress) => {
        if (!files.length) {
          throw new ImportError(
            problems.length
              ? `Nothing to import (${plural(problems.length, 'item')} skipped)`
              : 'The folder is empty'
          )
        }
        const result = await importFilesAsProject(
          name,
          files.map(f => ({
            path: f.path,
            size: f.file.size,
            read: async () => f.file,
          })),
          {
            csrfToken: getMeta('ol-csrfToken'),
            maxFileSize: MAX_FILE_SIZE(),
            onProgress: progress,
            signal: task.controller.signal,
          }
        )
        await addProject(result.projectId, name, folderId)
        finishProject(task, name, result, problems, folderId)
      }),
    [addProject, enqueue, finishProject]
  )

  const uploadIntoProject = useCallback(
    (prompt: ConflictPrompt, overwrite: boolean) => {
      const blocked = new Set(prompt.blocked)
      const existing = new Set(prompt.overwrite)
      const items = prompt.items.filter(
        i => !blocked.has(i.path) && (overwrite || !existing.has(i.path))
      )
      const problems: SkippedFile[] = [
        ...prompt.skipped,
        ...prompt.blocked.map(path => ({
          path,
          reason: 'a folder or file with this name is in the way',
        })),
        ...(overwrite
          ? []
          : prompt.overwrite.map(path => ({ path, reason: 'already exists (kept)' }))),
      ]
      const title = `${plural(items.length, 'file')} → ${prompt.projectName}`
      enqueue({ icon: 'files', title }, async (task, progress) => {
        if (!items.length) throw new ImportError('Nothing to upload')
        const bytesTotal = items.reduce((n, i) => n + i.size, 0) || 1
        let bytesDone = 0
        let uploaded = 0
        for (let i = 0; i < items.length; i++) {
          if (task.controller.signal.aborted) {
            throw Object.assign(new ImportError('Upload cancelled'), {
              cancelMessage: `Cancelled after ${plural(uploaded, 'file')} (those stay in the project)`,
            })
          }
          const item = items[i]
          const report = (loaded: number) =>
            progress({
              phase: 'uploading',
              filesDone: i,
              filesTotal: items.length,
              current: item.path,
              bytesDone: bytesDone + loaded,
              bytesTotal,
            })
          report(0)
          try {
            const res = await uploadProjectFile(
              prompt.projectId,
              item.file,
              item.path,
              getMeta('ol-csrfToken'),
              (loaded, total) => report(total ? (loaded / total) * item.size : 0),
              task.controller.signal
            )
            if (res.ok) uploaded++
            else problems.push({ path: item.path, reason: res.reason })
          } catch (err: any) {
            if (task.controller.signal.aborted) {
              // files uploaded so far stay in the project; say so
              throw Object.assign(new ImportError('Upload cancelled'), {
                cancelMessage: `Cancelled after ${plural(uploaded, 'file')} (those stay in the project)`,
              })
            }
            problems.push({ path: item.path, reason: err?.message ?? 'failed' })
          }
          bytesDone += item.size
        }
        const project = live.current.loadedProjects.find(
          (p: Project) => p.id === prompt.projectId
        )
        if (project && uploaded) {
          updateProjectViewData({
            ...project,
            lastUpdated: new Date().toISOString(),
          })
        }
        if (!uploaded) {
          patchTask(task.id, { problems })
          throw new ImportError('No file was uploaded')
        }
        const { failed, note } = tally(problems)
        patchTask(task.id, {
          status: failed ? 'partial' : 'done',
          projectId: prompt.projectId,
          problems,
          message: failed
            ? `${plural(uploaded, 'file')} added; ${failed} not uploaded${note}`
            : `${plural(uploaded, 'file')} added${note}`,
        })
        announce(
          `${plural(uploaded, 'file')} added to ${prompt.projectName}${failed ? `, ${failed} not uploaded` : ''}`
        )
      })
    },
    [announce, enqueue, patchTask, updateProjectViewData]
  )

  /** Files (and folders as subfolders) for an existing project: check for name clashes first. */
  const prepareUpload = useCallback(
    async (
      target: Extract<DropTarget, { kind: 'row' }>,
      sources: DropSource[]
    ) => {
      const items: ConflictPrompt['items'] = []
      const skipped: SkippedFile[] = []
      const add = (path: string, file: File) =>
        items.push({ path, file, size: file.size, read: async () => file })
      for (const s of sources) {
        if (s.kind === 'folder') {
          s.files.forEach(f => add(`${s.name}/${f.path}`, f.file))
          s.ignored.forEach(p => skipped.push({ path: `${s.name}/${p}`, reason: 'ignored' }))
          s.errors.forEach(e => skipped.push({ path: s.name, reason: e }))
        } else {
          // dotfiles like .DS_Store; build outputs (.aux, .bbl …) are allowed into an existing project
          const hidden = s.name.startsWith('.') && s.name !== '.latexmkrc'
          if (hidden) skipped.push({ path: s.name, reason: 'ignored' })
          else add(s.name, s.file)
        }
      }
      const max = MAX_FILE_SIZE()
      const fitting = items.filter(i => {
        if (i.size > max) {
          skipped.push({ path: i.path, reason: `larger than ${formatSize(max)}` })
          return false
        }
        return true
      })
      let existing: string[] = []
      try {
        const res = await getJSON<{ entities: Array<{ path: string }> }>(
          `/project/${target.projectId}/entities`
        )
        existing = res.entities.map(e => e.path.replace(/^\//, ''))
      } catch {
        // can't check: the server overwrites same-named files, so ask about none
      }
      const files = new Set(existing)
      const dirs = new Set<string>()
      for (const p of existing) {
        const parts = p.split('/')
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
      }
      const overwrite: string[] = []
      const blocked: string[] = []
      for (const i of fitting) {
        const parts = i.path.split('/')
        const parentIsFile = parts
          .slice(0, -1)
          .some((_, k) => files.has(parts.slice(0, k + 1).join('/')))
        if (dirs.has(i.path) || parentIsFile) blocked.push(i.path)
        else if (files.has(i.path)) overwrite.push(i.path)
      }
      const prompt: ConflictPrompt = {
        projectId: target.projectId,
        projectName: target.projectName,
        items: fitting,
        overwrite,
        blocked,
        skipped,
      }
      if (overwrite.length || blocked.length) {
        setConflictPrompt(prompt)
        announce(
          `${plural(overwrite.length + blocked.length, 'file')} already exist in ${target.projectName}`
        )
      } else {
        uploadIntoProject(prompt, false)
      }
    },
    [announce, uploadIntoProject]
  )

  /** Entry point for drops and the keyboard menu. */
  const ingest = useCallback(
    (sources: DropSource[], target: DropTarget) => {
      if (!sources.length) {
        announce('Nothing to upload')
        return
      }
      const pageFolder = target.kind === 'row' ? defaultTarget().folderId : target.folderId
      if (target.kind === 'row') {
        // zips always become projects; files and folders go into the row's project
        sources.filter(s => s.kind === 'zip').forEach(s => createFromZip((s as any).file, pageFolder))
        const rest = sources.filter(s => s.kind !== 'zip')
        if (rest.length) prepareUpload(target, rest)
        return
      }
      const loose: File[] = []
      for (const s of sources) {
        if (s.kind === 'zip') createFromZip(s.file, pageFolder)
        else if (s.kind === 'folder') {
          createFromFiles(
            s.name,
            'folder',
            s.files,
            [
              ...s.errors.map(e => ({ path: s.name, reason: e })),
              ...s.ignored.map(path => ({ path, reason: 'ignored' })),
            ],
            pageFolder
          )
        } else loose.push(s.file)
      }
      if (loose.length) {
        const ignored = loose.filter(f => ignoredFilePath(f.name)).map(f => f.name)
        const files = loose.filter(f => !ignoredFilePath(f.name))
        if (!files.length) {
          const title = loose.length === 1 ? loose[0].name : plural(loose.length, 'file')
          enqueue({ icon: 'files', title }, async task => {
            patchTask(task.id, {
              problems: ignored.map(path => ({ path, reason: 'ignored (system or build file)' })),
            })
            throw new ImportError('Nothing to import: these files are ignored')
          })
          return
        }
        suggestProjectName(files).then(name => {
          setFilesPrompt({ files, ignored, folderId: pageFolder, name })
          announce(
            `Create a new project from ${plural(files.length, 'file')}? Dialog open.`
          )
        })
      }
    },
    [announce, createFromFiles, createFromZip, defaultTarget, enqueue, patchTask, prepareUpload]
  )

  // ---------------------------------------------------------------- window drag listeners

  const ingestRef = useRef(ingest)
  ingestRef.current = ingest

  useEffect(() => {
    let internal = false
    let hideTimer = 0
    let lastKey = ''
    const hide = () => {
      window.clearTimeout(hideTimer)
      lastKey = ''
      setDrag(null)
    }
    const ours = (e: DragEvent) =>
      !internal && isFileDrag(e.dataTransfer) && !modalOpen()

    const onDragStart = () => {
      internal = true // something on the page is being dragged
    }
    const onDragEnd = () => {
      internal = false
    }
    const onDragOver = (e: DragEvent) => {
      if (!ours(e)) return
      e.preventDefault()
      e.dataTransfer!.dropEffect = 'copy'
      const { target, el } = resolveTarget(e.target, dragCarriesZip(e.dataTransfer))
      const r = el?.getBoundingClientRect()
      const rect = r ? { top: r.top, left: r.left, width: r.width, height: r.height } : null
      const key = JSON.stringify([target, rect])
      if (key !== lastKey) {
        if (!lastKey) document.body.classList.add('cl-file-dragging')
        lastKey = key
        setDrag({ target, rect })
        setAnnouncement(describeTarget(target))
      }
      // dragover fires continuously while the pointer is over the window
      window.clearTimeout(hideTimer)
      hideTimer = window.setTimeout(() => {
        document.body.classList.remove('cl-file-dragging')
        hide()
        setAnnouncement('')
      }, 350)
    }
    const onDrop = (e: DragEvent) => {
      document.body.classList.remove('cl-file-dragging')
      if (!ours(e)) {
        internal = false
        return
      }
      e.preventDefault()
      const { target } = resolveTarget(e.target, dragCarriesZip(e.dataTransfer))
      const pending = snapshotDataTransfer(e.dataTransfer!)
      hide()
      resolveDropSources(pending)
        .then(sources => ingestRef.current(sources, target))
        .catch(err => setAnnouncement(`Could not read the dropped items: ${err?.message ?? err}`))
    }
    window.addEventListener('dragstart', onDragStart, true)
    window.addEventListener('dragend', onDragEnd, true)
    window.addEventListener('dragenter', onDragOver)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    return () => {
      window.clearTimeout(hideTimer)
      window.removeEventListener('dragstart', onDragStart, true)
      window.removeEventListener('dragend', onDragEnd, true)
      window.removeEventListener('dragenter', onDragOver)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', onDrop)
    }
  }, [resolveTarget])

  const ctx = useMemo(() => ({ ingest, defaultTarget }), [ingest, defaultTarget])

  return (
    <DropzoneContext.Provider value={ctx}>
      {children}
      <DropOverlay drag={drag} />
      <div className="visually-hidden" role="status" aria-live="polite" aria-atomic="true" data-testid="cl-drop-live">
        {announcement}
      </div>
      <DropToasts
        tasks={tasks}
        onCancel={cancelTask}
        onDismiss={id => setTasks(ts => ts.filter(t => t.id !== id))}
      />
      {filesPrompt && (
        <FilesPromptModal
          prompt={filesPrompt}
          folderLabel={folderName(filesPrompt.folderId)}
          onCancel={() => setFilesPrompt(null)}
          onCreate={name => {
            const p = filesPrompt
            setFilesPrompt(null)
            createFromFiles(
              name,
              'files',
              p.files.map(file => ({ path: file.name, file })),
              p.ignored.map(path => ({ path, reason: 'ignored (system or build file)' })),
              p.folderId
            )
          }}
        />
      )}
      {conflictPrompt && (
        <ConflictModal
          prompt={conflictPrompt}
          onCancel={() => {
            setConflictPrompt(null)
            announce('Upload cancelled')
          }}
          onDecide={overwrite => {
            const p = conflictPrompt
            setConflictPrompt(null)
            uploadIntoProject(p, overwrite)
          }}
        />
      )}
    </DropzoneContext.Provider>
  )
}

function describeTarget(t: DropTarget) {
  switch (t.kind) {
    case 'row':
      return `Drop to add the files to “${t.projectName}”`
    case 'folder':
      return t.folderId
        ? `Drop to create a project in the folder “${t.label}”`
        : 'Drop to create a project (no folder)'
    default:
      return t.folderId
        ? `Drop a .zip, a folder or files to create a project in “${t.label}”`
        : 'Drop a .zip, a folder or files to create a project'
  }
}

// ------------------------------------------------------------------ overlay

function DropOverlay({
  drag,
}: {
  drag: {
    target: DropTarget
    rect: { top: number; left: number; width: number; height: number } | null
  } | null
}) {
  if (!drag) return null
  const { target, rect } = drag
  return (
    <div
      className={`cl-dropzone-overlay cl-dropzone-${target.kind}`}
      data-testid="cl-dropzone-overlay"
      data-target-kind={target.kind}
      aria-hidden="true"
    >
      {rect && (
        <div
          className="cl-dropzone-target"
          style={{
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
          }}
        />
      )}
      <div className="cl-dropzone-hint">
        {target.kind === 'row' ? (
          <FileArrowUp size={22} weight="duotone" />
        ) : (
          <FolderSimplePlus size={22} weight="duotone" />
        )}
        <span>{describeTarget(target)}</span>
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ toasts

function TaskIcon({ task }: { task: Task }) {
  if (task.status === 'done') return <CheckCircle size={20} weight="fill" className="cl-drop-ok" />
  if (task.status === 'error' || task.status === 'partial')
    return <WarningCircle size={20} weight="fill" className="cl-drop-bad" />
  if (task.icon === 'zip') return <FileZip size={20} weight="duotone" />
  if (task.icon === 'folder') return <Folder size={20} weight="duotone" />
  return <FileArrowUp size={20} weight="duotone" />
}

function progressText(p: ImportProgress | null) {
  if (!p) return 'Starting…'
  if (p.phase === 'finishing') return 'Finishing…'
  const pct = Math.round((p.bytesDone / (p.bytesTotal || 1)) * 100)
  return p.filesTotal > 1
    ? `File ${Math.min(p.filesDone + 1, p.filesTotal)} of ${p.filesTotal} · ${pct}%`
    : `Uploading · ${pct}%`
}

function DropToasts({
  tasks,
  onCancel,
  onDismiss,
}: {
  tasks: Task[]
  onCancel: (t: Task) => void
  onDismiss: (id: number) => void
}) {
  if (!tasks.length) return null
  return (
    <section className="cl-drop-toasts" aria-label="Uploads" data-testid="cl-drop-toasts">
      {tasks.map(task => {
        const active = task.status === 'queued' || task.status === 'running'
        const pct =
          task.progress && task.status === 'running'
            ? Math.round((task.progress.bytesDone / (task.progress.bytesTotal || 1)) * 100)
            : 0
        return (
          <div
            key={task.id}
            className={`cl-drop-toast cl-drop-${task.status}`}
            data-testid="cl-drop-toast"
            data-status={task.status}
            data-project-id={task.projectId}
          >
            <div className="cl-drop-toast-head">
              <TaskIcon task={task} />
              <span className="cl-drop-toast-title" title={task.title} translate="no">
                {task.title}
              </span>
              {active ? (
                <button
                  type="button"
                  className="cl-drop-toast-btn"
                  onClick={() => onCancel(task)}
                  aria-label={`Cancel ${task.title}`}
                >
                  Cancel
                </button>
              ) : (
                <button
                  type="button"
                  className="cl-icon-btn cl-drop-toast-close"
                  onClick={() => onDismiss(task.id)}
                  aria-label={`Dismiss ${task.title}`}
                >
                  <X size={16} />
                </button>
              )}
            </div>
            {active && (
              <>
                <div
                  className="cl-drop-progress"
                  role="progressbar"
                  aria-label={`${task.title} progress`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={pct}
                >
                  <div style={{ width: `${task.status === 'queued' ? 0 : pct}%` }} />
                </div>
                <div className="cl-drop-toast-status">
                  {task.status === 'queued' ? 'Waiting…' : progressText(task.progress)}
                  {task.progress?.current && task.status === 'running' && (
                    <span className="cl-drop-current" title={task.progress.current}>
                      {' '}
                      {task.progress.current}
                    </span>
                  )}
                </div>
              </>
            )}
            {!active && (
              <div className="cl-drop-toast-status">
                {task.message}
                {task.projectId && (task.status === 'done' || task.status === 'partial') && (
                  <a className="cl-drop-open" href={`/project/${task.projectId}`}>
                    Open project
                  </a>
                )}
              </div>
            )}
            {!active && task.problems && task.problems.length > 0 && (
              <details
                className="cl-drop-problems"
                open={task.problems.length <= 5 && task.status !== 'done'}
              >
                <summary>
                  {(() => {
                    const { failed, ignored } = tally(task.problems!)
                    return [
                      failed && `${plural(failed, 'file')} not imported`,
                      ignored && `${ignored} ignored`,
                    ]
                      .filter(Boolean)
                      .join(', ')
                  })()}
                </summary>
                <ul>
                  {task.problems.slice(0, 50).map((p, i) => (
                    <li key={i}>
                      <span translate="no">{p.path}</span>: {p.reason}
                    </li>
                  ))}
                  {task.problems.length > 50 && <li>and {task.problems.length - 50} more</li>}
                </ul>
              </details>
            )}
          </div>
        )
      })}
    </section>
  )
}

// ------------------------------------------------------------------ modals

function FilesPromptModal({
  prompt,
  folderLabel,
  onCancel,
  onCreate,
}: {
  prompt: FilesPrompt
  folderLabel: string
  onCancel: () => void
  onCreate: (name: string) => void
}) {
  const [name, setName] = useState(prompt.name)
  const valid = name.trim() !== '' && !/[/\\]/.test(name) && name.length <= 150
  const shown = prompt.files.slice(0, 12)
  return (
    <OLModal show onHide={onCancel} id="cl-drop-files-modal">
      <OLModalHeader closeButton>
        <OLModalTitle as="h3">
          Create a new project from {plural(prompt.files.length, 'file')}?
        </OLModalTitle>
      </OLModalHeader>
      <form
        onSubmit={e => {
          e.preventDefault()
          if (valid) onCreate(name.trim())
        }}
      >
        <OLModalBody>
          <label htmlFor="cl-drop-project-name" className="form-label">
            Project name
          </label>
          <OLFormControl
            id="cl-drop-project-name"
            value={name}
            autoFocus
            onChange={e => setName(e.target.value)}
            onFocus={e => (e.target as HTMLInputElement).select()}
          />
          <p className="small text-muted mt-2 mb-1">
            {prompt.folderId ? `Folder: ${folderLabel}. ` : ''}The main document is picked
            automatically (the <code>.tex</code> file with <code>\documentclass</code>,
            preferring <code>main.tex</code>).
          </p>
          <ul className="cl-drop-file-list small" translate="no">
            {shown.map(f => (
              <li key={f.name}>
                {f.name} <span className="text-muted">({formatSize(f.size)})</span>
              </li>
            ))}
            {prompt.files.length > shown.length && (
              <li>and {prompt.files.length - shown.length} more</li>
            )}
          </ul>
          {prompt.ignored.length > 0 && (
            <p className="small text-muted mb-0">
              Ignored: {prompt.ignored.join(', ')}
            </p>
          )}
        </OLModalBody>
        <OLModalFooter>
          <OLButton variant="secondary" onClick={onCancel}>
            Cancel
          </OLButton>
          <OLButton variant="primary" type="submit" disabled={!valid}>
            Create project
          </OLButton>
        </OLModalFooter>
      </form>
    </OLModal>
  )
}

function ConflictModal({
  prompt,
  onCancel,
  onDecide,
}: {
  prompt: ConflictPrompt
  onCancel: () => void
  onDecide: (overwrite: boolean) => void
}) {
  const others = prompt.items.length - prompt.overwrite.length - prompt.blocked.length
  return (
    <OLModal show onHide={onCancel} id="cl-drop-conflict-modal">
      <OLModalHeader closeButton>
        <OLModalTitle as="h3">Files already exist in “{prompt.projectName}”</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        {prompt.overwrite.length > 0 && (
          <>
            <p className="mb-1">The following files already exist in this project:</p>
            <ul className="cl-drop-file-list" translate="no">
              {prompt.overwrite.slice(0, 20).map(p => (
                <li key={p}>
                  <strong>{p}</strong>
                </li>
              ))}
              {prompt.overwrite.length > 20 && <li>and {prompt.overwrite.length - 20} more</li>}
            </ul>
            <p>Do you want to overwrite them?</p>
          </>
        )}
        {prompt.blocked.length > 0 && (
          <>
            <p className="mb-1">
              These can’t be uploaded, a folder or file with the same name is in the way:
            </p>
            <ul className="cl-drop-file-list" translate="no">
              {prompt.blocked.slice(0, 20).map(p => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </>
        )}
        {others > 0 && (
          <p className="small text-muted mb-0">
            {plural(others, 'other file')} will be uploaded either way.
          </p>
        )}
      </OLModalBody>
      <OLModalFooter>
        <OLButton variant="secondary" onClick={onCancel}>
          Cancel
        </OLButton>
        {prompt.overwrite.length > 0 && others > 0 && (
          <OLButton variant="secondary" onClick={() => onDecide(false)}>
            Skip existing
          </OLButton>
        )}
        {prompt.overwrite.length > 0 ? (
          <OLButton variant="danger" onClick={() => onDecide(true)}>
            Overwrite
          </OLButton>
        ) : (
          others > 0 && (
            <OLButton variant="primary" onClick={() => onDecide(false)}>
              Upload the others
            </OLButton>
          )
        )}
      </OLModalFooter>
    </OLModal>
  )
}

// ------------------------------------------------------------------ keyboard path (top bar)

/** "Upload" menu: the same imports without drag and drop. */
export function DropzoneUploadMenu() {
  const ctx = useContext(DropzoneContext)
  const folderInput = useRef<HTMLInputElement>(null)
  const filesInput = useRef<HTMLInputElement>(null)
  if (!ctx) return null
  const take = (input: HTMLInputElement | null) => {
    if (!input?.files?.length) return
    const files = Array.from(input.files)
    input.value = ''
    ctx.ingest(sourcesFromInputFiles(files), ctx.defaultTarget())
  }
  return (
    <>
      <OLDropdown align="end">
        <OLDropdownToggle
          id="cl-upload-menu-toggle"
          variant="secondary"
          className="cl-upload-toggle"
          aria-label="Upload a folder or files"
        >
          <UploadSimple size={18} aria-hidden="true" />
          <span className="ms-1 d-none d-xl-inline">Upload</span>
        </OLDropdownToggle>
        <OLDropdownMenu>
          <li role="none">
            <OLDropdownItem as="button" onClick={() => folderInput.current?.click()}>
              Folder as a new project…
            </OLDropdownItem>
          </li>
          <li role="none">
            <OLDropdownItem as="button" onClick={() => filesInput.current?.click()}>
              Files or .zip as new project…
            </OLDropdownItem>
          </li>
          <li role="none" className="cl-upload-hint" aria-hidden="true">
            Tip: you can also drop files, folders and zips anywhere on this page.
          </li>
        </OLDropdownMenu>
      </OLDropdown>
      <input
        ref={folderInput}
        type="file"
        className="d-none"
        data-testid="cl-upload-folder-input"
        // @ts-expect-error non-standard attribute (all current browsers)
        webkitdirectory=""
        multiple
        onChange={e => take(e.currentTarget)}
      />
      <input
        ref={filesInput}
        type="file"
        className="d-none"
        data-testid="cl-upload-files-input"
        multiple
        onChange={e => take(e.currentTarget)}
      />
    </>
  )
}
