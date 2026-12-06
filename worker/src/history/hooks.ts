/**
 * Glue between the api's file-tree mutations (worker/src/api/ops.ts) and the history change log in ProjectDO.
 * Upstream equivalent: ProjectEntityUpdateHandler → DocumentUpdater/project-history "project structure" updates
 * (addFile / renameFile / removeFile), translated by project-history UpdateTranslator into history-v1 operations.
 */
import type { Env, ObjectId, ProjectDORpc } from '../contracts'
import { gitBlobHash } from '../lib/hash'
import { convertPathname, type Origin, type RawOperation, type Scalar } from '../project-do/history'

export type { Origin }

/**
 * ProjectDO RPC with the optional history arguments (contracts.ts lists the 3-arg forms;
 * the extra trailing parameters are optional, so the DO still satisfies ProjectDORpc).
 */
export type HistoryProjectDO = Omit<ProjectDORpc, 'createDoc' | 'deleteDoc' | 'setDocLines'> & {
  createDoc(docId: ObjectId, lines: string[], userId: ObjectId | null, origin?: Origin): Promise<void>
  deleteDoc(docId: ObjectId, origin?: Origin, userId?: ObjectId | null): Promise<void>
  setDocLines(docId: ObjectId, lines: string[], userId: ObjectId | null, source: string, origin?: Origin): Promise<void>
}
export const historyDO = (stub: ProjectDORpc) => stub as unknown as HistoryProjectDO

export interface HistoryHookCtx {
  env: Env
  projectId: ObjectId
  userId: ObjectId | null
  origin?: Origin
}

/** project_blobs row for a doc's content blob (ProjectDO.createDoc writes the bytes to R2 under the same hash). */
export async function registerDocBlob(env: Env, projectId: ObjectId, lines: string[]) {
  const bytes = new TextEncoder().encode(lines.join('\n'))
  const hash = await gitBlobHash(bytes)
  await env.DB.prepare('INSERT OR IGNORE INTO project_blobs (project_id, hash, byte_length) VALUES (?, ?, ?)')
    .bind(projectId, hash, bytes.byteLength)
    .run()
  return hash
}

async function record(ctx: HistoryHookCtx, stub: ProjectDORpc, ops: RawOperation[]) {
  if (ops.length === 0) return
  await stub.recordHistoryChange(ops, ctx.userId, ctx.origin)
}

/** add-file for a binary file (`{hash, byteLength}` + linked-file metadata, as history-v1 stores it). */
export async function recordAddFile(ctx: HistoryHookCtx, stub: ProjectDORpc, path: string, hash: string, byteLength: number, linkedFileData?: unknown) {
  const file: { hash: string; byteLength: number; metadata?: Record<string, Scalar> } = { hash, byteLength }
  if (linkedFileData && typeof linkedFileData === 'object') file.metadata = linkedFileData as Record<string, Scalar>
  await record(ctx, stub, [{ pathname: convertPathname(path), file }])
}

/** Renames/moves (folder renames move every file beneath them). */
export async function recordMoves(ctx: HistoryHookCtx, stub: ProjectDORpc, moves: Array<{ from: string; to: string }>) {
  await record(
    ctx,
    stub,
    moves.filter(m => m.from !== m.to).map(m => ({ pathname: convertPathname(m.from), newPathname: convertPathname(m.to) })),
  )
}

/** Removal of binary files (docs are removed by ProjectDO.deleteDoc, which records its own change). */
export async function recordRemoves(ctx: HistoryHookCtx, stub: ProjectDORpc, paths: string[]) {
  await record(ctx, stub, paths.map(p => ({ pathname: convertPathname(p), newPathname: '' })))
}
