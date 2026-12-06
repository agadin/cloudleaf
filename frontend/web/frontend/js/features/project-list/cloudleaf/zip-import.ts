/**
 * Cloudleaf: "Upload project (.zip)" for large zips.
 *
 * The Worker cannot take a several-hundred-MB zip in one request (100 MB body cap, 128 MB memory),
 * so big zips are unpacked in the browser and imported file-by-file:
 *   POST /project/new/import {projectName}   → empty project
 *   POST /project/:id/upload  (per entry, relativePath creates folders, max 50 MB per file)
 *   POST /project/:id/import/finish          → server picks the root doc
 * Small zips (and browsers without DecompressionStream) still use the single-request server-side
 * import (POST /project/new/upload). Exposed to Uppy as an uploader plugin so the Dashboard's
 * status bar shows the progress.
 */
import { BasePlugin } from '@uppy/core'
import type { Uppy, UppyFile } from '@uppy/core'
import {
  importableEntries,
  readZipDirectory,
  readZipEntry,
  zipSupportedInBrowser,
  ZipFormatError,
} from './zip-reader'

/** Zips up to this size go to the server in one request (it unzips in memory). */
export const SERVER_IMPORT_MAX_SIZE = 20 * 1024 * 1024
/** Largest zip accepted by the browser-side import. */
export const MAX_PROJECT_ZIP_SIZE = 2 * 1024 * 1024 * 1024

export type ImportProgress = {
  phase: 'uploading' | 'finishing'
  filesDone: number
  filesTotal: number
  current?: string
  bytesDone: number
  bytesTotal: number
}

export type SkippedFile = { path: string; reason: string }

export type ImportResult = { projectId: string; skipped: SkippedFile[] }

export class ImportError extends Error {
  constructor(
    message: string,
    public status = 0,
    public body: unknown = null
  ) {
    super(message)
  }
}

type XhrResult = { status: number; body: any }

function xhrPost(
  url: string,
  body: FormData | string,
  csrfToken: string,
  onProgress?: (loaded: number, total: number) => void,
  timeout = 0,
  signal?: AbortSignal
): Promise<XhrResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ImportError('Upload cancelled'))
      return
    }
    const xhr = new XMLHttpRequest()
    const onAbort = () => xhr.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const done = () => signal?.removeEventListener('abort', onAbort)
    xhr.open('POST', url, true)
    xhr.setRequestHeader('X-CSRF-TOKEN', csrfToken)
    xhr.setRequestHeader('Accept', 'application/json')
    if (typeof body === 'string') {
      xhr.setRequestHeader('Content-Type', 'application/json')
    }
    xhr.timeout = timeout
    if (onProgress) {
      xhr.upload.addEventListener('progress', ev => {
        if (ev.lengthComputable) onProgress(ev.loaded, ev.total)
      })
    }
    xhr.addEventListener('abort', () => {
      done()
      reject(new ImportError('Upload cancelled'))
    })
    xhr.addEventListener('load', () => {
      done()
      let parsed: any = xhr.responseText
      try {
        parsed = JSON.parse(xhr.responseText)
      } catch {}
      resolve({ status: xhr.status, body: parsed })
    })
    xhr.addEventListener('error', () => {
      done()
      reject(new ImportError('Network error while uploading'))
    })
    xhr.addEventListener('timeout', () => {
      done()
      reject(new ImportError('The upload timed out'))
    })
    xhr.send(body)
  })
}

export const ERROR_TEXT: Record<string, string> = {
  file_too_large: 'file is larger than 50 MB',
  invalid_filename: 'invalid file name',
  duplicate_file_name: 'a folder with this name already exists',
  project_has_too_many_files: 'too many files in the project',
}

export function projectNameOf(fileName: string) {
  const n = fileName.split('/').pop()!.replace(/\.zip$/i, '').trim()
  return n || 'Untitled'
}

/** The original single-request import (server unzips). */
export async function importZipOnServer(
  file: Blob,
  fileName: string,
  csrfToken: string,
  onProgress: (p: ImportProgress) => void,
  timeout = 0,
  signal?: AbortSignal
): Promise<ImportResult> {
  const fd = new FormData()
  fd.append('qqfile', file, fileName)
  fd.append('name', fileName)
  const res = await xhrPost(
    '/project/new/upload',
    fd,
    csrfToken,
    (loaded, total) =>
      onProgress({
        phase: 'uploading',
        filesDone: 0,
        filesTotal: 1,
        bytesDone: loaded,
        bytesTotal: total,
      }),
    timeout,
    signal
  )
  if (res.status !== 200 || !res.body?.project_id) {
    const code = res.body?.error
    throw new ImportError(
      code ? String(code).replace(/_/g, ' ') : `Upload failed (HTTP ${res.status})`,
      res.status,
      res.body
    )
  }
  return { projectId: res.body.project_id, skipped: [] }
}

/** One file of a project being imported (zip entry, dropped file, file from a dropped folder). */
export type ImportItem = {
  /** Path inside the project, "/"-separated, no leading slash. */
  path: string
  size: number
  read: () => Promise<Blob>
}

export type ImportOpts = {
  csrfToken: string
  maxFileSize: number
  onProgress: (p: ImportProgress) => void
  /** Polled between files; true aborts the import (and deletes the partial project). */
  isCancelled?: () => boolean
  /** Aborts the request in flight too (Cloudleaf dropzone). */
  signal?: AbortSignal
}

/**
 * POST /project/:id/upload for one file (relativePath creates the folders; an existing file of the
 * same name is overwritten). Retries network errors and 5xx twice. Resolves with the skip reason
 * when the server refuses this file (422), throws on other failures.
 */
export async function uploadProjectFile(
  projectId: string,
  data: Blob,
  path: string,
  csrfToken: string,
  onLoaded?: (loaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const name = path.split('/').pop()!
  let res: XhrResult | null = null
  for (let attempt = 0; attempt < 3; attempt++) {
    const fd = new FormData()
    fd.append('qqfile', data, name)
    fd.append('name', name)
    fd.append('relativePath', path)
    try {
      res = await xhrPost(
        `/project/${projectId}/upload`,
        fd,
        csrfToken,
        onLoaded,
        0,
        signal
      )
    } catch (err) {
      if (attempt === 2 || signal?.aborted) throw err
      continue
    }
    if (res.status < 500) break
  }
  if (res && res.status === 200 && res.body?.success) return { ok: true }
  const code = res?.body?.error
  if (res && res.status === 422 && code) {
    return { ok: false, reason: ERROR_TEXT[code] ?? String(code).replace(/_/g, ' ') }
  }
  throw new ImportError(
    `Uploading ${path} failed (HTTP ${res?.status ?? 0})`,
    res?.status ?? 0,
    res?.body
  )
}

/**
 * Create an empty project and upload the items one at a time, then let the server pick the root
 * doc. Shared by the browser-side zip import and the dashboard dropzone (folders / loose files).
 */
export async function importFilesAsProject(
  projectName: string,
  items: ImportItem[],
  opts: ImportOpts
): Promise<ImportResult> {
  const { csrfToken, maxFileSize, onProgress, isCancelled, signal } = opts
  const cancelled = () => Boolean(isCancelled?.() || signal?.aborted)
  if (items.length === 0) {
    throw new ImportError('There are no files to import')
  }
  const skipped: SkippedFile[] = []
  const uploadable = items.filter(({ size, path }) => {
    if (size > maxFileSize) {
      skipped.push({ path, reason: ERROR_TEXT.file_too_large })
      return false
    }
    return true
  })
  if (uploadable.length === 0) {
    throw new ImportError(
      `None of the files can be imported (${skipped.length} larger than 50 MB)`
    )
  }
  const bytesTotal = uploadable.reduce((n, x) => n + x.size, 0) || 1
  let bytesDone = 0

  const created = await xhrPost(
    '/project/new/import',
    JSON.stringify({ projectName }),
    csrfToken,
    undefined,
    0,
    signal
  )
  if (created.status !== 200 || !created.body?.project_id) {
    throw new ImportError(
      `Could not create the project (HTTP ${created.status})`,
      created.status,
      created.body
    )
  }
  const projectId: string = created.body.project_id

  try {
    for (let i = 0; i < uploadable.length; i++) {
      if (cancelled()) throw new ImportError('Upload cancelled')
      const item = uploadable[i]
      const report = (loaded: number) =>
        onProgress({
          phase: 'uploading',
          filesDone: i,
          filesTotal: uploadable.length,
          current: item.path,
          bytesDone: bytesDone + loaded,
          bytesTotal,
        })
      report(0)
      const data = await item.read()
      const res = await uploadProjectFile(
        projectId,
        data,
        item.path,
        csrfToken,
        (loaded, total) => report(total ? (loaded / total) * item.size : 0),
        signal
      )
      if (!res.ok) skipped.push({ path: item.path, reason: res.reason })
      bytesDone += item.size
    }
    if (cancelled()) throw new ImportError('Upload cancelled')
    onProgress({
      phase: 'finishing',
      filesDone: uploadable.length,
      filesTotal: uploadable.length,
      bytesDone: bytesTotal,
      bytesTotal,
    })
    const fin = await xhrPost(
      `/project/${projectId}/import/finish`,
      '{}',
      csrfToken
    )
    if (fin.status !== 200) {
      throw new ImportError(
        `Finishing the import failed (HTTP ${fin.status})`,
        fin.status,
        fin.body
      )
    }
  } catch (err) {
    // don't leave a half-imported project behind
    await fetch(`/project/${projectId}`, {
      method: 'DELETE',
      headers: { 'X-CSRF-TOKEN': csrfToken },
    }).catch(() => {})
    throw err
  }
  return { projectId, skipped }
}

/** Unzip in the browser and upload the entries one at a time. */
export async function importZipInBrowser(
  file: Blob,
  fileName: string,
  opts: ImportOpts
): Promise<ImportResult> {
  const items = importableEntries(await readZipDirectory(file))
  if (items.length === 0) {
    throw new ImportError('The zip file contains no files to import')
  }
  return importFilesAsProject(
    projectNameOf(fileName),
    items.map(({ entry, path }) => ({
      path,
      size: entry.size,
      read: () => readZipEntry(file, entry),
    })),
    opts
  )
}

/**
 * Server-side import for small zips (and browsers without DecompressionStream), browser-side
 * import for large ones; falls back to the server when the browser reader cannot parse the zip.
 */
export async function importZip(
  blob: Blob,
  fileName: string,
  opts: ImportOpts & { timeout?: number }
): Promise<ImportResult> {
  const browserOk = zipSupportedInBrowser()
  if (blob.size <= SERVER_IMPORT_MAX_SIZE || !browserOk) {
    if (blob.size > opts.maxFileSize) {
      throw new ImportError(
        'This browser cannot unpack large zip files; please use a current browser'
      )
    }
    return importZipOnServer(
      blob,
      fileName,
      opts.csrfToken,
      opts.onProgress,
      opts.timeout,
      opts.signal
    )
  }
  try {
    return await importZipInBrowser(blob, fileName, opts)
  } catch (err) {
    // an archive the browser-side reader cannot handle: let the server try if it can take it
    if (err instanceof ZipFormatError && blob.size <= opts.maxFileSize) {
      return importZipOnServer(
        blob,
        fileName,
        opts.csrfToken,
        opts.onProgress,
        opts.timeout,
        opts.signal
      )
    }
    throw err
  }
}

type PluginOpts = {
  id?: string
  csrfToken: string
  maxFileSize: number
  timeout?: number
  onProgress?: (p: ImportProgress) => void
}

/** Uppy uploader: server-side import for small zips, browser-side import for large ones. */
export class CloudleafZipImport extends BasePlugin<PluginOpts> {
  constructor(uppy: Uppy, opts: PluginOpts) {
    super(uppy, { id: 'CloudleafZipImport', ...opts })
    this.id = opts.id ?? 'CloudleafZipImport'
    this.type = 'uploader'
  }

  install() {
    this.uppy.addUploader(this.handleUpload)
  }

  uninstall() {
    ;(this.uppy as any).removeUploader(this.handleUpload)
  }

  private importOne = async (file: UppyFile): Promise<ImportResult> => {
    const opts = (this as any).opts as PluginOpts
    const blob = file.data as Blob
    const fileName = file.name || 'project.zip'
    const progress = (p: ImportProgress) => {
      const current = this.uppy.getFile(file.id)
      if (current) {
        this.uppy.emit('upload-progress', current, {
          uploader: this,
          bytesUploaded: p.bytesDone,
          bytesTotal: p.bytesTotal,
        })
      }
      opts.onProgress?.(p)
    }
    return importZip(blob, fileName, {
      csrfToken: opts.csrfToken,
      maxFileSize: opts.maxFileSize,
      timeout: opts.timeout,
      onProgress: progress,
      isCancelled: () => !this.uppy.getFile(file.id),
    })
  }

  private handleUpload = async (fileIDs: string[]) => {
    for (const id of fileIDs) {
      const file = this.uppy.getFile(id)
      if (!file) continue
      this.uppy.emit('upload-start' as any, [file])
      try {
        const result = await this.importOne(file)
        this.uppy.emit('upload-success', this.uppy.getFile(id), {
          status: 200,
          body: { project_id: result.projectId, skipped: result.skipped },
          uploadURL: undefined as any,
        })
      } catch (err: any) {
        const error =
          err instanceof Error ? err : new Error(String(err ?? 'Upload failed'))
        this.uppy.emit('upload-error', this.uppy.getFile(id), error, {
          status: err?.status ?? 0,
          body: err?.body ?? {},
        } as any)
      }
    }
  }
}
