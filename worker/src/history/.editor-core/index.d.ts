// Hand-written types for the subset of overleaf-editor-core used by the history module (see index.js).
import type { RawChange } from '../../project-do/history'

export type RawFile = { hash?: string; stringLength?: number; byteLength?: number; rangesHash?: string; content?: string; operations?: unknown[]; metadata?: Record<string, unknown> }
export interface RawSnapshot { files: Record<string, RawFile>; projectVersion?: string; v2DocVersions?: Record<string, { pathname: string; v: number }>; timestamp?: string }
export interface RawChunk { history: { snapshot: RawSnapshot; changes: RawChange[] }; startVersion: number }

export class Blob {
  constructor(hash: string, byteLength?: number, stringLength?: number)
  static EMPTY_HASH: string
  getHash(): string
  getByteLength(): number | undefined
  getStringLength(): number | undefined
}

export class BlobStoreBase {
  getString(hash: string): Promise<string>
  getObject<T = unknown>(hash: string): Promise<T>
  fetchString(hash: string): Promise<string>
}

export class File {
  getContent(opts?: { filterTrackedDeletes?: boolean }): string | null | undefined
  isEditable(): boolean
  getHash(): string | null
  getByteLength(): number | null | undefined
  getStringLength(): number | null | undefined
  getMetadata(): Record<string, unknown> | undefined
  load(kind: 'eager' | 'lazy' | 'hollow', blobStore: unknown): Promise<File>
  toRaw(): RawFile
}

export class Operation {
  getPathname(): string
}

export class Change {
  static fromRaw(raw: RawChange): Change
  toRaw(): RawChange
  getOperations(): Operation[]
  getTimestamp(): Date
}

export class Snapshot {
  static fromRaw(raw: RawSnapshot): Snapshot
  toRaw(): RawSnapshot
  applyAll(changes: Change[], opts?: { strict?: boolean }): void
  getFile(pathname: string): File | null | undefined
  getFilePathnames(): string[]
  getTimestamp(): Date | null | undefined
}

export class Chunk {
  static fromRaw(raw: RawChunk): Chunk
  toRaw(): RawChunk
  getStartVersion(): number
  getEndVersion(): number
  getChanges(): Change[]
  getSnapshot(): Snapshot
}

export class ScanOp {}
export class RetainOp extends ScanOp { length: number }
export class InsertOp extends ScanOp { insertion: string }
export class RemoveOp extends ScanOp { length: number }
export class TextOperation {
  static fromJSON(raw: { textOperation: unknown[]; contentHash?: string }): TextOperation
  ops: ScanOp[]
  apply(s: string): string
}

export interface FileTreeDiffEntry {
  origin: string | null
  chain: string[]
  edited: boolean
  firstEditedAtChainIndex: number | null
  file: File | null
  deletedAtChangeIndex: number | null
}
export function buildFileTreeDiff(
  changes: Change[],
  options?: { initialPathnames?: Iterable<string>; onMoveCollision?: (entry: FileTreeDiffEntry, operation: { getPathname(): string; getNewPathname(): string }) => void },
): { entries: Map<string, FileTreeDiffEntry>; removed: FileTreeDiffEntry[] }
