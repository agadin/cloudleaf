// Cloudleaf dashboard dropzone: turn an OS drag-and-drop (or a file/folder <input>) into a list of
// sources: zip archives, folders (walked recursively) and loose files. No React, no network, so the
// tree walk can be unit-tested with mock entries (worker/test/api/dropzone-collect.test.ts).
//
// Folders are read with DataTransferItem.webkitGetAsEntry() (Chrome, Edge, Firefox, Safari); where
// that is missing, getAsFileSystemHandle() is used. Both must be called synchronously inside the
// drop event (the DataTransfer is emptied afterwards), so snapshotDataTransfer() does that first and
// resolveDropSources() does the async walking later.
import { shouldIgnoreZipPath } from '../../cloudleaf/zip-reader'

/** A file inside a dropped folder, `path` relative to that folder ("/"-separated). */
export type DroppedFile = { path: string; file: File }

export type DropSource =
  | { kind: 'zip'; name: string; file: File }
  | {
      kind: 'folder'
      name: string
      files: DroppedFile[]
      /** paths left out by the ignore rules (folders end with "/") */
      ignored: string[]
      /** unreadable entries, or the "too many files" note */
      errors: string[]
    }
  | { kind: 'file'; name: string; file: File }

/** Same cap as the server (MAX_ENTITIES_PER_PROJECT in worker/src/api/names.ts). */
export const MAX_FOLDER_FILES = 2000

const ZIP_MIME = new Set([
  'application/zip',
  'application/x-zip',
  'application/x-zip-compressed',
  'multipart/x-zip',
])

export const isZipName = (name: string) => /\.zip$/i.test(name)

/**
 * Ignore rules for folder drops: the zip-import rules (shouldIgnoreZipPath: __MACOSX, .git, .venv,
 * dotfiles, LaTeX build outputs …) plus every hidden directory (.vscode, .idea, .github …) and
 * node_modules, which a Finder folder often has and a zip export usually doesn't.
 */
export function ignoredDirName(name: string): boolean {
  return (
    name.startsWith('.') ||
    name === 'node_modules' ||
    shouldIgnoreZipPath(`${name}/x`)
  )
}
export const ignoredFilePath = (path: string) => shouldIgnoreZipPath(path)

/** The parts of DataTransfer used here (kept structural so this file also compiles for workerd tests). */
export interface DataTransferLike {
  types?: ReadonlyArray<string> | { length: number; [i: number]: string }
  items?: { length: number; [i: number]: DataTransferItemLike }
  files?: { length: number; [i: number]: File }
}
export interface DataTransferItemLike {
  kind: string
  type: string
  getAsFile: () => File | null
}

/** True for a drag of OS files (types contains "Files"), not for in-page drags. */
export function isFileDrag(dt: DataTransferLike | null | undefined): boolean {
  if (!dt) return false
  return Array.from(dt.types ?? [] as string[]).includes('Files')
}

/** During dragover only kind/type of the items are visible: does the drag carry a zip? */
export function dragCarriesZip(dt: DataTransferLike | null | undefined): boolean {
  if (!dt?.items) return false
  return Array.from(dt.items).some(
    i => i.kind === 'file' && ZIP_MIME.has(i.type)
  )
}

// ---- minimal shapes of the two directory APIs (so tests can pass mocks) ----

export interface EntryLike {
  name: string
  isFile: boolean
  isDirectory: boolean
  file?: (ok: (f: File) => void, err?: (e: unknown) => void) => void
  createReader?: () => {
    readEntries: (
      ok: (entries: EntryLike[]) => void,
      err?: (e: unknown) => void
    ) => void
  }
}

export interface HandleLike {
  kind: 'file' | 'directory'
  name: string
  getFile?: () => Promise<File>
  values?: () => AsyncIterable<HandleLike>
}

type Pending = {
  file: File | null
  entry: EntryLike | null
  handle: Promise<HandleLike | null> | null
}

/** Must run synchronously inside the drop event handler. */
export function snapshotDataTransfer(dt: DataTransferLike): Pending[] {
  const out: Pending[] = []
  const items = dt.items ? Array.from(dt.items) : []
  if (items.length) {
    for (const item of items) {
      if (item.kind !== 'file') continue
      const anyItem = item as any
      let entry: EntryLike | null = null
      let handle: Promise<HandleLike | null> | null = null
      if (typeof anyItem.webkitGetAsEntry === 'function') {
        entry = anyItem.webkitGetAsEntry() ?? null
      } else if (typeof anyItem.getAsFileSystemHandle === 'function') {
        handle = Promise.resolve(anyItem.getAsFileSystemHandle()).catch(
          () => null
        )
      }
      out.push({ file: item.getAsFile(), entry, handle })
    }
    return out
  }
  for (const file of Array.from(dt.files ?? [])) {
    out.push({ file, entry: null, handle: null })
  }
  return out
}

function readAllEntries(dir: EntryLike): Promise<EntryLike[]> {
  // readEntries returns batches (100 in Chrome) until it returns an empty list
  const reader = dir.createReader!()
  const all: EntryLike[] = []
  return new Promise((resolve, reject) => {
    const next = () =>
      reader.readEntries(batch => {
        if (!batch.length) resolve(all)
        else {
          all.push(...batch)
          next()
        }
      }, reject)
    next()
  })
}

const entryFile = (e: EntryLike) =>
  new Promise<File>((resolve, reject) => e.file!(resolve, reject))

type WalkResult = { files: DroppedFile[]; ignored: string[]; errors: string[] }

class TooManyFiles extends Error {}

/** Walk a dropped directory entry. Paths are relative to `root` (its own name is not included). */
export async function walkEntry(
  root: EntryLike,
  maxFiles = MAX_FOLDER_FILES
): Promise<WalkResult> {
  const res: WalkResult = { files: [], ignored: [], errors: [] }
  const visit = async (dir: EntryLike, prefix: string) => {
    let kids: EntryLike[]
    try {
      kids = await readAllEntries(dir)
    } catch {
      res.errors.push(`${prefix || dir.name + '/'}: could not be read`)
      return
    }
    kids.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const kid of kids) {
      const path = prefix + kid.name
      if (kid.isDirectory) {
        if (ignoredDirName(kid.name)) res.ignored.push(path + '/')
        else await visit(kid, path + '/')
      } else if (kid.isFile) {
        if (ignoredFilePath(path)) {
          res.ignored.push(path)
          continue
        }
        if (res.files.length >= maxFiles) throw new TooManyFiles()
        try {
          res.files.push({ path, file: await entryFile(kid) })
        } catch {
          res.errors.push(`${path}: could not be read`)
        }
      }
    }
  }
  try {
    await visit(root, '')
  } catch (e) {
    if (!(e instanceof TooManyFiles)) throw e
    res.errors.push(`more than ${maxFiles} files (a project can hold at most ${maxFiles})`)
  }
  return res
}

/** Same walk over the File System Access API (getAsFileSystemHandle). */
export async function walkHandle(
  root: HandleLike,
  maxFiles = MAX_FOLDER_FILES
): Promise<WalkResult> {
  const res: WalkResult = { files: [], ignored: [], errors: [] }
  const visit = async (dir: HandleLike, prefix: string) => {
    const kids: HandleLike[] = []
    try {
      for await (const h of dir.values!()) kids.push(h)
    } catch {
      res.errors.push(`${prefix || dir.name + '/'}: could not be read`)
      return
    }
    kids.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const kid of kids) {
      const path = prefix + kid.name
      if (kid.kind === 'directory') {
        if (ignoredDirName(kid.name)) res.ignored.push(path + '/')
        else await visit(kid, path + '/')
      } else {
        if (ignoredFilePath(path)) {
          res.ignored.push(path)
          continue
        }
        if (res.files.length >= maxFiles) throw new TooManyFiles()
        try {
          res.files.push({ path, file: await kid.getFile!() })
        } catch {
          res.errors.push(`${path}: could not be read`)
        }
      }
    }
  }
  try {
    await visit(root, '')
  } catch (e) {
    if (!(e instanceof TooManyFiles)) throw e
    res.errors.push(`more than ${maxFiles} files (a project can hold at most ${maxFiles})`)
  }
  return res
}

function fileSource(file: File): DropSource {
  return isZipName(file.name)
    ? { kind: 'zip', name: file.name, file }
    : { kind: 'file', name: file.name, file }
}

/** Second half of a drop: walk folders, classify files. */
export async function resolveDropSources(
  pending: Pending[],
  maxFiles = MAX_FOLDER_FILES
): Promise<DropSource[]> {
  const out: DropSource[] = []
  for (const p of pending) {
    if (p.entry?.isDirectory) {
      out.push({ kind: 'folder', name: p.entry.name, ...(await walkEntry(p.entry, maxFiles)) })
      continue
    }
    const handle = p.handle ? await p.handle : null
    if (handle?.kind === 'directory') {
      out.push({ kind: 'folder', name: handle.name, ...(await walkHandle(handle, maxFiles)) })
      continue
    }
    let file = p.file
    if (!file && p.entry?.isFile) file = await entryFile(p.entry).catch(() => null)
    if (!file && handle?.getFile) file = await handle.getFile().catch(() => null)
    if (file) out.push(fileSource(file))
  }
  return out
}

/** Files from <input type=file webkitdirectory> / <input multiple>: group by top folder. */
export function sourcesFromInputFiles(
  files: File[],
  maxFiles = MAX_FOLDER_FILES
): DropSource[] {
  const out: DropSource[] = []
  const folders = new Map<string, Extract<DropSource, { kind: 'folder' }>>()
  for (const file of files) {
    const rel = ((file as any).webkitRelativePath as string | undefined) || ''
    const parts = rel.split('/').filter(Boolean)
    if (parts.length < 2) {
      out.push(fileSource(file))
      continue
    }
    const top = parts[0]
    let folder = folders.get(top)
    if (!folder) {
      folder = { kind: 'folder', name: top, files: [], ignored: [], errors: [] }
      folders.set(top, folder)
      out.push(folder)
    }
    const dirs = parts.slice(1, -1)
    const path = parts.slice(1).join('/')
    const badDir = dirs.findIndex(ignoredDirName)
    if (badDir >= 0) {
      const ignoredDir = parts.slice(1, badDir + 2).join('/') + '/'
      if (!folder.ignored.includes(ignoredDir)) folder.ignored.push(ignoredDir)
    } else if (ignoredFilePath(path)) {
      folder.ignored.push(path)
    } else if (folder.files.length >= maxFiles) {
      const note = `more than ${maxFiles} files (a project can hold at most ${maxFiles})`
      if (!folder.errors.includes(note)) folder.errors.push(note)
    } else {
      folder.files.push({ path, file })
    }
  }
  for (const f of folders.values()) {
    f.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  }
  return out
}

/** A default project name for loose files: the \documentclass file's name unless it is "main". */
export async function suggestProjectName(files: File[]): Promise<string> {
  const tex = files.filter(f => /\.tex$/i.test(f.name))
  for (const f of tex) {
    if (f.size > 2 * 1024 * 1024) continue
    const head = await f
      .slice(0, 64 * 1024)
      .text()
      .catch(() => '')
    if (/^[^%\n]*\\documentclass/m.test(head)) {
      const base = f.name.replace(/\.tex$/i, '')
      return base.toLowerCase() === 'main' ? 'New project' : base
    }
  }
  return 'New project'
}
