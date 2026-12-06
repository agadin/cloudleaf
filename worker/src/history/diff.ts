/**
 * Ports of project-history DiffManager.js, DiffGenerator.js and FileTreeDiffGenerator.js.
 * Copyright Overleaf (AGPL-3.0) for the ported logic.
 */
import { ApiError } from '../api/ops'
import { convertToDiffUpdates, type DiffOp, type DiffUpdate, type UpdateMeta } from './chunk-translator'
import { buildFileTreeDiff, Chunk, type FileTreeDiffEntry, type Snapshot } from './.editor-core/index.js'
import type { HistoryStore, LoadedChunk } from './store'
import { toRawChunk } from './store'

const MAX_CHUNK_REQUESTS = 10

// ---------------------------------------------------------------- DiffManager
/** _getChunks: walk back from toVersion until a chunk starts at or before fromVersion. */
async function getChunks(store: HistoryStore, fromVersion: number, toVersion: number): Promise<LoadedChunk[]> {
  const n = await store.version()
  let chunksRequested = 0
  let lastChunkStartVersion = toVersion
  const chunks: LoadedChunk[] = []
  const next = async () => {
    const chunk = await store.chunkAtVersion(lastChunkStartVersion, n)
    lastChunkStartVersion = chunk.startVersion
    chunksRequested += 1
    chunks.push(chunk)
  }
  await next()
  while (chunksRequested < MAX_CHUNK_REQUESTS && fromVersion < lastChunkStartVersion && lastChunkStartVersion > 0) await next()
  if (chunksRequested >= MAX_CHUNK_REQUESTS) throw new ApiError(400, { message: 'Diff spans too many chunks' })
  return chunks
}

/** _concatChunks: the oldest chunk's snapshot followed by every change. */
function concatChunks(chunks: LoadedChunk[]): LoadedChunk {
  chunks.reverse()
  const first = chunks[0]!
  return { startVersion: first.startVersion, snapshot: first.snapshot, changes: chunks.flatMap(c => c.changes) }
}

export async function getChunksAsSingleChunk(store: HistoryStore, fromVersion: number, toVersion: number) {
  return concatChunks(await getChunks(store, fromVersion, toVersion))
}

export async function getDiff(store: HistoryStore, pathname: string, fromVersion: number, toVersion: number) {
  const chunk = await getChunksAsSingleChunk(store, fromVersion, toVersion)
  const result = await convertToDiffUpdates(store.blobs, chunk, pathname, fromVersion, toVersion)
  if ('binary' in result) return { binary: true as const }
  return buildDiff(result.initialContent, result.updates)
}

export async function getFileTreeDiff(store: HistoryStore, fromVersion: number, toVersion: number) {
  const chunk = await getChunksAsSingleChunk(store, fromVersion, toVersion)
  return buildFileTreeDiffResponse(chunk, fromVersion, toVersion)
}

// ---------------------------------------------------------------- DiffGenerator
export type DiffPart = { u: string; meta?: UpdateMeta } | { i: string; meta: UpdateMeta } | { d: string; meta: UpdateMeta }
type AnyPart = { u?: string; i?: string; d?: string; meta?: UpdateMeta }

export class ConsistencyError extends Error {}

export function buildDiff(initialContent: string, updates: DiffUpdate[]): DiffPart[] {
  let diff: AnyPart[] = [{ u: initialContent }]
  for (const update of updates) diff = applyUpdateToDiff(diff, update)
  return compressDiff(diff) as DiffPart[]
}

/** lodash xor for two arrays (symmetric difference, SameValueZero). */
function xor<T>(a: T[], b: T[]): T[] {
  const sa = new Set(a)
  const sb = new Set(b)
  return [...new Set([...a.filter(x => !sb.has(x)), ...b.filter(x => !sa.has(x))])]
}

export function compressDiff(diff: AnyPart[]): AnyPart[] {
  const newDiff: AnyPart[] = []
  for (const part of diff) {
    const users = part.meta?.users ?? []
    if (part.meta?.origin?.kind === 'history-resync') {
      // inserts become unchanged text, deletes are skipped
      if (part.u != null) newDiff.push(part)
      else if (part.i != null) newDiff.push({ u: part.i })
      continue
    }
    if (newDiff.length === 0) {
      newDiff.push(part)
      continue
    }
    const lastPart = newDiff[newDiff.length - 1]!
    const lastUsers = lastPart.meta?.users ?? []
    if (xor(users, lastUsers).length > 0) {
      newDiff.push(part)
      continue
    }
    if (lastPart.i != null && part.i != null) {
      lastPart.i += part.i
      lastPart.meta!.start_ts = Math.min(lastPart.meta!.start_ts, part.meta!.start_ts)
      lastPart.meta!.end_ts = Math.max(lastPart.meta!.end_ts, part.meta!.end_ts)
    } else if (lastPart.d != null && part.d != null) {
      lastPart.d += part.d
      lastPart.meta!.start_ts = Math.min(lastPart.meta!.start_ts, part.meta!.start_ts)
      lastPart.meta!.end_ts = Math.max(lastPart.meta!.end_ts, part.meta!.end_ts)
    } else {
      newDiff.push(part)
    }
  }
  return newDiff
}

export function applyOpToDiff(diff: AnyPart[], op: DiffOp & { broken?: boolean }, meta: UpdateMeta): AnyPart[] {
  let remainingDiff = diff.slice()
  let consumedDiff: AnyPart[]
  ;({ consumedDiff, remainingDiff } = consumeToOffset(remainingDiff, op.p))
  const newDiff = consumedDiff
  if ('i' in op && op.i != null) {
    newDiff.push({ i: op.i, meta })
  } else if ('d' in op && op.d != null) {
    ;({ consumedDiff, remainingDiff } = consumeDiffAffectedByDeleteOp(remainingDiff, op, meta))
    newDiff.push(...(consumedDiff || []))
  }
  newDiff.push(...(remainingDiff || []))
  return newDiff
}

export function applyUpdateToDiff(diff: AnyPart[], update: DiffUpdate): AnyPart[] {
  for (const op of update.op as Array<DiffOp & { broken?: boolean }>) {
    // parts from one update share its meta object, as upstream (compressDiff's timestamp merging mutates it)
    if (op.broken !== true) diff = applyOpToDiff(diff, op, update.meta)
  }
  return diff
}

function consumeToOffset(remainingDiff: AnyPart[], totalOffset: number) {
  let part: AnyPart | undefined
  const consumedDiff: AnyPart[] = []
  let position = 0
  while ((part = remainingDiff.shift())) {
    const length = lengthOfPart(part)
    if (part.d != null) {
      consumedDiff.push(part)
    } else if (position + length >= totalOffset) {
      const partOffset = totalOffset - position
      if (partOffset > 0) consumedDiff.push(slicePart(part, 0, partOffset))
      if (partOffset < length) remainingDiff.unshift(slicePart(part, partOffset))
      break
    } else {
      position += length
      consumedDiff.push(part)
    }
  }
  return { consumedDiff, remainingDiff }
}

function consumeDiffAffectedByDeleteOp(remainingDiff: AnyPart[], deleteOp: { p: number; d: string }, meta: UpdateMeta) {
  const consumedDiff: AnyPart[] = []
  let remainingOp: { p: number; d: string } | null = deleteOp
  while (remainingOp && remainingDiff.length > 0) {
    let newPart: AnyPart | null | undefined
    ;({ newPart, remainingDiff, remainingOp } = consumeDeletedPart(remainingDiff, remainingOp, meta))
    if (newPart != null) consumedDiff.push(newPart)
  }
  return { consumedDiff, remainingDiff }
}

function consumeDeletedPart(remainingDiff: AnyPart[], op: { p: number; d: string }, meta: UpdateMeta) {
  let newPart: AnyPart | null | undefined
  let remainingOp: { p: number; d: string } | null = null
  const part = remainingDiff.shift()!
  const partLength = lengthOfPart(part)
  if (part.d != null) {
    // skip existing deletes
    remainingOp = op
    newPart = part
  } else if (partLength > op.d.length) {
    // only the first bit of the part has been deleted
    remainingDiff.unshift(slicePart(part, op.d.length))
    const deletedContent = contentOfPart(part).slice(0, op.d.length)
    if (deletedContent !== op.d) throw new ConsistencyError(`deleted content, '${deletedContent}', does not match delete op, '${op.d}'`)
    if (part.u != null) newPart = { d: op.d, meta }
    else if (part.i != null) newPart = null
    remainingOp = null
  } else if (partLength === op.d.length) {
    const deletedContent = contentOfPart(part)
    if (deletedContent !== op.d) throw new ConsistencyError(`deleted content, '${deletedContent}', does not match delete op, '${op.d}'`)
    if (part.u != null) newPart = { d: op.d, meta }
    else if (part.i != null) newPart = null
    remainingOp = null
  } else if (partLength < op.d.length) {
    const deletedContent = contentOfPart(part)
    const opContent = op.d.slice(0, deletedContent.length)
    if (deletedContent !== opContent) throw new ConsistencyError(`deleted content, '${deletedContent}', does not match delete op, '${opContent}'`)
    if (part.u) newPart = { d: part.u, meta }
    else if (part.i != null) newPart = null
    remainingOp = { p: op.p, d: op.d.slice(lengthOfPart(part)) }
  }
  return { newPart, remainingDiff, remainingOp }
}

function slicePart(basePart: AnyPart, from: number, to?: number): AnyPart {
  let part: AnyPart = {}
  if (basePart.u != null) part = { u: basePart.u.slice(from, to) }
  else if (basePart.i != null) part = { i: basePart.i.slice(from, to) }
  if (basePart.meta != null) part.meta = basePart.meta
  return part
}
const lengthOfPart = (part: AnyPart) => (part.u || part.d || part.i || '').length
const contentOfPart = (part: AnyPart) => part.u || part.d || part.i || ''

// ---------------------------------------------------------------- FileTreeDiffGenerator
export interface FileTreeDiffFile {
  pathname: string
  newPathname?: string
  operation?: 'added' | 'edited' | 'renamed' | 'removed'
  deletedAtV?: number
  editable?: boolean | null
}

export function buildFileTreeDiffResponse(rawChunk: LoadedChunk, fromVersion: number, toVersion: number): FileTreeDiffFile[] {
  const chunk = Chunk.fromRaw(structuredClone(toRawChunk(rawChunk)))
  const chunkStartVersion = chunk.getStartVersion()
  const changes = chunk.getChanges()
  // bring the chunk's snapshot forward to the file tree at fromVersion
  const initialSnapshot = chunk.getSnapshot()
  initialSnapshot.applyAll(changes.slice(0, fromVersion - chunkStartVersion))
  const { entries } = buildFileTreeDiff(changes.slice(fromVersion - chunkStartVersion, toVersion - chunkStartVersion), {
    initialPathnames: initialSnapshot.getFilePathnames(),
    onMoveCollision: (_entry, operation) => {
      throw new ApiError(500, { message: 'trying to move to file that already exists', pathname: operation.getPathname(), newPathname: operation.getNewPathname() })
    },
  })
  return Array.from(entries.values(), entry => buildDiffEntry(entry, initialSnapshot, fromVersion))
}

function buildDiffEntry(entry: FileTreeDiffEntry, initialSnapshot: Snapshot, fromVersion: number): FileTreeDiffFile {
  const { origin } = entry
  const pathname = entry.chain[entry.chain.length - 1]!
  const renamed = origin != null && pathname !== origin
  const diffEntry: FileTreeDiffFile = { pathname: origin ?? pathname }
  if (renamed) diffEntry.newPathname = pathname
  if (entry.deletedAtChangeIndex != null) {
    diffEntry.operation = 'removed'
    diffEntry.deletedAtV = fromVersion + entry.deletedAtChangeIndex
  } else if (origin == null) {
    diffEntry.operation = 'added'
  } else if (renamed) {
    diffEntry.operation = 'renamed'
  } else if (entry.edited) {
    diffEntry.operation = 'edited'
  }
  // editability lets the frontend know whether it can display a diff; an edit before anything else implies it
  const editedFirst = entry.file == null && entry.firstEditedAtChainIndex === 0
  const file = entry.file ?? (origin != null ? initialSnapshot.getFile(origin) : null)
  if (file != null && !editedFirst) diffEntry.editable = file.isEditable()
  return diffEntry
}
