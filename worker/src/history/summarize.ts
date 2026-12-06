/**
 * Port of project-history SummarizedUpdatesManager.js (GET /project/:id/updates).
 * Copyright Overleaf (AGPL-3.0) for the ported logic.
 *
 * Note the upstream quirk kept for the frontend: `nextBeforeTimestamp` holds a *version* (the start version of the
 * oldest chunk read), or is undefined once version 0 has been reached.
 */
import { convertToSummarizedUpdates, type ProjectOp, type SummarizedUpdate, type UpdateMeta, type UserRef } from './chunk-translator'
import type { Label } from './labels'
import type { LoadedChunk } from './store'

/** The parts of HistoryStore the summariser reads (HistoryStoreManager.getMostRecentChunk / getChunkAtVersion). */
export interface ChunkSource {
  version(): Promise<number>
  latestChunk(): Promise<LoadedChunk>
  chunkAtVersion(v: number, n?: number): Promise<LoadedChunk>
}

const MAX_CHUNK_REQUESTS = 5
const TIME_BETWEEN_DISTINCT_UPDATES = 5 * 60 * 1000 // five minutes

export interface Summarized {
  fromV: number
  toV: number
  meta: UpdateMeta
  labels: Label[]
  pathnames: Set<string>
  project_ops: ProjectOp[]
}

export async function getSummarizedProjectUpdates(
  store: ChunkSource,
  labels: Label[],
  options: { before?: number; min_count?: number } = {},
  translate: (chunk: LoadedChunk) => SummarizedUpdate[] = convertToSummarizedUpdates,
): Promise<{ updates: Summarized[]; nextBeforeTimestamp: number | undefined }> {
  const minCount = options.min_count || 25
  let nextVersionToRequest: number | null = options.before != null ? options.before : null

  const labelsByVersion: Record<number, Label[]> = {}
  for (const label of labels) (labelsByVersion[label.version] ??= []).push(label)

  const n = await store.version()
  let chunksRequested = 0
  let summarizedUpdates: Summarized[] = []
  let toV: number | null = null
  while (chunksRequested < MAX_CHUNK_REQUESTS && (nextVersionToRequest == null || nextVersionToRequest > 0) && summarizedUpdates.length < minCount) {
    // history-v1 returns 404 for versions past the end; clamp to the latest chunk instead.
    const chunk = nextVersionToRequest != null && nextVersionToRequest <= n ? await store.chunkAtVersion(nextVersionToRequest, n) : await store.latestChunk()
    let updateSet = translate(chunk)
    updateSet.reverse() // updates are returned in time order, but we want to go back in time
    if (options.before != null) updateSet = updateSet.filter(u => u.v < options.before!)
    ;({ summarizedUpdates, toV } = summarizeUpdates(updateSet, labelsByVersion, summarizedUpdates, toV))
    nextVersionToRequest = chunk.startVersion
    chunksRequested += 1
  }
  return { updates: summarizedUpdates, nextBeforeTimestamp: nextVersionToRequest != null && nextVersionToRequest > 0 ? nextVersionToRequest : undefined }
}

function summarizeUpdates(updates: SummarizedUpdate[], labels: Record<number, Label[]>, existing: Summarized[], toV: number | null) {
  const summarizedUpdates = existing.slice()
  for (const update of updates) {
    if (toV == null) toV = update.v + 1 // first update seen
    // skip empty updates (comment-only); only record their version
    if (update.project_ops.length === 0 && update.pathnames.length === 0) continue
    // the client needs the exact version a delete happened at, to be able to restore
    for (const projectOp of update.project_ops) projectOp.atV = update.v
    const summarizedUpdate = summarizedUpdates[summarizedUpdates.length - 1]
    const labelsForVersion = labels[update.v + 1] || []
    if (summarizedUpdate && shouldMergeUpdate(update, summarizedUpdate, labelsForVersion)) {
      mergeUpdate(update, summarizedUpdate)
    } else {
      const newUpdate: Summarized = {
        fromV: update.v,
        toV,
        meta: { users: update.meta.users, start_ts: update.meta.start_ts, end_ts: update.meta.end_ts },
        labels: labelsForVersion,
        pathnames: new Set(update.pathnames),
        project_ops: update.project_ops.slice(),
      }
      if (update.meta.origin) newUpdate.meta.origin = update.meta.origin
      summarizedUpdates.push(newUpdate)
    }
    toV = update.v
  }
  return { summarizedUpdates, toV }
}

function shouldMergeUpdate(update: SummarizedUpdate, summarized: Summarized, labels: Label[]): boolean {
  if (labels.length > 0) return false // split on labels
  const o = update.meta.origin
  const so = summarized.meta.origin
  if (o) {
    if (!so) return false
    if (o.kind !== so.kind) return false
    if (o.path !== so.path) return false
    if (o.kind === 'file-restore' && o.timestamp !== so.timestamp) return false
    if (o.kind === 'project-restore' && o.timestamp !== so.timestamp) return false
  } else if (so) {
    return false
  }
  // going backwards in time: the update comes before the summarized update
  if (summarized.meta.end_ts - update.meta.start_ts >= TIME_BETWEEN_DISTINCT_UPDATES) return false
  const updateHasTextOps = update.pathnames.length > 0
  const updateHasFileOps = update.project_ops.length > 0
  const summarizedHasTextOps = summarized.pathnames.size > 0
  const summarizedHasFileOps = summarized.project_ops.length > 0
  const isHistoryResync = o && ['history-resync', 'history-migration'].includes(o.kind)
  if (!isHistoryResync && ((updateHasTextOps && summarizedHasFileOps) || (updateHasFileOps && summarizedHasTextOps))) return false
  return true
}

/** lodash uniqBy(union(a, b), user => user?.id ?? user) for user ids / injected users. */
function unionUsers(a: UserRef[], b: UserRef[]): UserRef[] {
  const seen = new Set<unknown>()
  const out: UserRef[] = []
  for (const u of [...a, ...b]) {
    const key = u == null ? null : typeof u === 'object' && (u as { id?: unknown }).id != null ? (u as { id: unknown }).id : u
    if (seen.has(key)) continue
    seen.add(key)
    out.push(u)
  }
  return out
}

function mergeUpdate(update: SummarizedUpdate, summarized: Summarized) {
  summarized.meta.users = unionUsers(summarized.meta.users, update.meta.users)
  summarized.fromV = Math.min(summarized.fromV, update.v)
  summarized.toV = Math.max(summarized.toV, update.v + 1)
  summarized.meta.start_ts = Math.min(summarized.meta.start_ts, update.meta.start_ts)
  summarized.meta.end_ts = Math.max(summarized.meta.end_ts, update.meta.end_ts)
  for (const op of update.project_ops || []) {
    summarized.project_ops.push(op)
    // merging a file creation: any corresponding edit is redundant
    if ('add' in op) summarized.pathnames.delete(op.add.pathname)
  }
  for (const pathname of update.pathnames || []) summarized.pathnames.add(pathname)
}

/** HttpController.getUpdates response body (Sets → sorted arrays). */
export function updatesResponse(result: { updates: Summarized[]; nextBeforeTimestamp: number | undefined }) {
  return {
    updates: result.updates.map(u => ({ ...u, pathnames: Array.from(u.pathnames).sort() })),
    nextBeforeTimestamp: result.nextBeforeTimestamp,
  }
}
