/**
 * Port of project-history ChunkTranslator.js (UpdateSetBuilder, File, TextUpdateBuilder).
 * Copyright Overleaf (AGPL-3.0) for the ported logic.
 *
 * Specialised to rangesSupportEnabled=false: history never contains tracked changes (no `tracking` on scan ops and
 * no rangesHash), so TextUpdateBuilder reduces to plain retain/insert/remove bookkeeping and
 * removeTrackedDeletesFromString is the identity.
 */
import type { RawChange, Origin } from '../project-do/history'
import { ApiError } from '../api/ops'
import { InsertOp, RemoveOp, RetainOp, TextOperation, type RawFile } from './.editor-core/index.js'
import type { LoadedChunk, R2BlobStore } from './store'

export type UserRef = string | number | null
export interface UpdateMeta {
  users: UserRef[]
  start_ts: number
  end_ts: number
  origin?: Origin
}
export type ProjectOp = ({ add: { pathname: string } } | { rename: { pathname: string; newPathname: string } } | { remove: { pathname: string } }) & { atV?: number }
export interface SummarizedUpdate {
  meta: UpdateMeta
  v: number
  pathnames: string[]
  project_ops: ProjectOp[]
}
export type DiffOp = { i: string; p: number } | { d: string; p: number }
export interface DiffUpdate {
  meta: UpdateMeta
  v: number
  op: DiffOp[]
}

type RawOp = RawChange['operations'][number] & Record<string, unknown>
const has = (op: object, key: string) => Object.prototype.hasOwnProperty.call(op, key)

interface OperationInfo {
  authors: UserRef[]
  timestamp: Date
  version: number
  operation: RawOp
  origin?: Origin
}

export class HistFile {
  operations: OperationInfo[] = []
  constructor(public pathname: string, public snapshot: RawFile, public initialVersion: number) {}

  applyTextOperation(authors: UserRef[], timestamp: Date, version: number, operation: RawOp, origin?: Origin) {
    this.operations.push({ authors, timestamp, version, operation, origin })
  }

  rename(pathname: string) {
    this.pathname = pathname
  }

  async getDiffUpdates(blobs: R2BlobStore, fromVersion: number, toVersion: number): Promise<{ binary: true } | { initialContent: string; updates: DiffUpdate[] }> {
    if (this.snapshot.stringLength == null) return { binary: true }
    let content = this.snapshot.content ?? (await blobs.getString(this.snapshot.hash!))
    let initialContent: string | undefined
    const updates: DiffUpdate[] = []
    for (const info of this.operations) {
      if (!('textOperation' in info.operation)) continue
      const { authors, timestamp, version, operation } = info
      if (version >= fromVersion && initialContent === undefined) initialContent = content
      let ops: DiffOp[]
      ;({ content, ops } = convertTextOperation(content, operation))
      if (fromVersion <= version && version < toVersion) {
        const update: DiffUpdate = { meta: { users: authors, start_ts: timestamp.getTime(), end_ts: timestamp.getTime() }, v: version, op: ops }
        if (info.origin) update.meta.origin = info.origin
        updates.push(update)
      }
    }
    if (initialContent === undefined) initialContent = content
    return { initialContent, updates }
  }
}

/** TextUpdateBuilder without tracked changes. */
function convertTextOperation(source: string, raw: RawOp): { content: string; ops: DiffOp[] } {
  const textOp = TextOperation.fromJSON(raw as unknown as { textOperation: unknown[] })
  let sourceCursor = 0
  let result = ''
  const changes: DiffOp[] = []
  for (const op of textOp.ops) {
    if (op instanceof RetainOp) {
      result += source.slice(sourceCursor, sourceCursor + op.length)
      sourceCursor += op.length
    } else if (op instanceof InsertOp) {
      changes.push({ i: op.insertion, p: result.length })
      result += op.insertion
    } else if (op instanceof RemoveOp) {
      changes.push({ d: source.slice(sourceCursor, sourceCursor + op.length), p: result.length })
      sourceCursor += op.length
    }
  }
  if (sourceCursor < source.length) result += source.slice(sourceCursor)
  return { content: result, ops: changes }
}

interface CurrentUpdate {
  meta: UpdateMeta
  v: number
  pathnames: Set<string>
  project_ops: ProjectOp[]
}

export class UpdateSetBuilder {
  version: number
  summarizedUpdates: SummarizedUpdate[] = []
  files: Record<string, HistFile | null> = Object.create(null)
  private currentUpdate!: CurrentUpdate

  constructor(startVersion: number, files: Record<string, RawFile>) {
    this.version = startVersion
    for (const pathname in files) this.files[pathname] = new HistFile(pathname, files[pathname]!, startVersion)
  }

  getFile(pathname: string) {
    return this.files[pathname]
  }

  applyChange(change: RawChange) {
    const timestamp = new Date(change.timestamp)
    const authors: UserRef[] = [...(change.authors ?? []).map(id => (id == null ? null : id)), ...(change.v2Authors ?? [])]
    this.currentUpdate = {
      meta: { users: authors, start_ts: timestamp.getTime(), end_ts: timestamp.getTime() },
      v: this.version,
      pathnames: new Set(),
      project_ops: [],
    }
    if (change.origin) this.currentUpdate.meta.origin = change.origin
    for (const op of change.operations) this.applyOperation(op as RawOp, timestamp, authors, change.origin)
    this.summarizedUpdates.push({ ...this.currentUpdate, pathnames: Array.from(this.currentUpdate.pathnames) })
    this.version += 1
  }

  private applyOperation(op: RawOp, timestamp: Date, authors: UserRef[], origin?: Origin) {
    if (has(op, 'textOperation')) this.applyTextOperation(op, timestamp, authors, origin)
    else if (has(op, 'newPathname') && op.newPathname !== '') this.applyRenameOperation(op)
    else if (has(op, 'newPathname') && op.newPathname === '') this.applyRemoveFileOperation(op)
    else if (has(op, 'file')) this.applyAddFileOperation(op)
  }

  private applyTextOperation(op: RawOp, timestamp: Date, authors: UserRef[], origin?: Origin) {
    const { pathname } = op
    if (pathname === '') return // "pathname is empty for text operation"
    const file = this.files[pathname]
    if (file == null) {
      this.files[pathname] = null // marker for a missing file
      return
    }
    file.applyTextOperation(authors, timestamp, this.version, op, origin)
    this.currentUpdate.pathnames.add(pathname)
  }

  private applyRenameOperation(op: RawOp) {
    const { pathname } = op
    const newPathname = op.newPathname as string
    const file = this.files[pathname]
    if (file == null) {
      this.files[pathname] = null
      return
    }
    file.rename(newPathname)
    delete this.files[pathname]
    this.files[newPathname] = file
    this.currentUpdate.project_ops.push({ rename: { pathname, newPathname } })
  }

  private applyAddFileOperation(op: RawOp) {
    const { pathname } = op
    this.files[pathname] = new HistFile(pathname, op.file as RawFile, this.version)
    this.currentUpdate.project_ops.push({ add: { pathname } })
  }

  private applyRemoveFileOperation(op: RawOp) {
    const { pathname } = op
    const file = this.files[pathname]
    if (file == null) {
      this.files[pathname] = null
      return
    }
    delete this.files[pathname]
    this.currentUpdate.project_ops.push({ remove: { pathname } })
  }
}

export function convertToSummarizedUpdates(chunk: LoadedChunk): SummarizedUpdate[] {
  const builder = new UpdateSetBuilder(chunk.startVersion, chunk.snapshot.files)
  for (const change of chunk.changes) builder.applyChange(change)
  return builder.summarizedUpdates
}

export async function convertToDiffUpdates(blobs: R2BlobStore, chunk: LoadedChunk, pathname: string, fromVersion: number, toVersion: number) {
  let version = chunk.startVersion
  const builder = new UpdateSetBuilder(version, chunk.snapshot.files)
  let file: HistFile | null = null
  for (const change of chunk.changes) {
    // the last file in fromVersion..toVersion that has the pathname we want
    if (fromVersion <= version && version <= toVersion) {
      const current = builder.getFile(pathname)
      if (current) file = current
    }
    builder.applyChange(change)
    version += 1
  }
  if (fromVersion <= version && version <= toVersion) {
    const current = builder.getFile(pathname)
    if (current) file = current
  }
  // an empty diff if the file was flagged as missing with an explicit null
  if (builder.getFile(pathname) === null) return { initialContent: '', updates: [] as DiffUpdate[] }
  if (file == null) throw new ApiError(404, { message: `pathname '${pathname}' not found in range` })
  return file.getDiffUpdates(blobs, fromVersion, toVersion)
}
