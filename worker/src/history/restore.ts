/**
 * Restores (web RestoreManager.mjs): restore a deleted file, revert a file, revert the whole project, and the
 * version zip download. Writes go through the api's file-tree ops (D1 + ProjectDO + socket events) with a history
 * `origin`, so the History panel shows "Restored ..." entries exactly like Overleaf.
 *
 * Cloudleaf differences (documented, deliberate):
 *  - reverting a path that is currently a doc to text content keeps the doc (ProjectDO.setDocLines with the
 *    restore origin) instead of delete + re-create, so open editors stay attached; unchanged binaries are skipped.
 *  - rangesSupportEnabled=false: no comment/tracked-change ranges are restored (upstream refuses revert entirely
 *    without ranges support).
 */
import type { Env, ObjectId } from '../contracts'
import { emitToRoom, projectDO } from '../api/do'
import { classifyUpload, isEditable, textToLines } from '../api/names'
import { addDoc, addFileWithHash, ApiError, deleteEntity, mkdirp, type Ctx } from '../api/ops'
import { getProject, loadTree, type Tree } from '../api/project-store'
import { zipSync } from 'fflate'
import { historyDO, type Origin } from './hooks'
import type { File, Snapshot } from './.editor-core/index.js'
import { EMPTY_HASH, type HistoryStore } from './store'

type Restored = { _id: string; type: 'doc' | 'file' }

const dirAndBase = (pathname: string) => {
  const i = pathname.lastIndexOf('/')
  return i < 0 ? { dirname: '', basename: pathname } : { dirname: pathname.slice(0, i), basename: pathname.slice(i + 1) }
}
/** node path.extname */
const extname = (basename: string) => {
  const i = basename.lastIndexOf('.')
  return i <= 0 ? '' : basename.slice(i)
}
const ordinal = (n: number) => {
  const s = n % 100
  if (s >= 11 && s <= 13) return `${n}th`
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** moment(date).format('Do MMM YY H:mm:ss') (UTC) */
export function restoredOnDate(d = new Date()) {
  const p2 = (n: number) => String(n).padStart(2, '0')
  return `${ordinal(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${p2(d.getUTCFullYear() % 100)} ${d.getUTCHours()}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`
}
/** RestoreManager._addEntityWithUniqueName naming */
export function uniqueRestoreName(tree: Tree, folderId: string, basename: string): string {
  if (!tree.childNamed(folderId, basename)) return basename
  const ext = extname(basename)
  const stem = ext ? basename.slice(0, -ext.length) : basename
  return `${stem} (Restored on ${restoredOnDate()})${ext}`
}

async function ensureProjectBlob(env: Env, projectId: ObjectId, hash: string, byteLength: number) {
  await env.DB.prepare('INSERT OR IGNORE INTO project_blobs (project_id, hash, byte_length) VALUES (?, ?, ?)').bind(projectId, hash, byteLength).run()
}

/** Content of a snapshot file: text (editable) or bytes; plus a blob hash/length usable for a binary file entity. */
async function readSnapshotFile(store: HistoryStore, file: File, register = true): Promise<{ text: string | null; hash: string; byteLength: number; bytes: () => Promise<Uint8Array> }> {
  const hash = file.getHash()
  if (!file.isEditable()) {
    const h = hash ?? EMPTY_HASH
    return { text: null, hash: h, byteLength: file.getByteLength() ?? 0, bytes: () => store.blobs.getBytes(h) }
  }
  await file.load('eager', store.blobs)
  const text = file.getContent() ?? ''
  const bytes = async () => new TextEncoder().encode(text)
  if (!register) return { text, hash: hash ?? '', byteLength: -1, bytes }
  const blob = await store.blobs.putString(text) // no-op upload when the blob exists; registers project_blobs
  return { text, hash: blob.hash, byteLength: blob.byteLength, bytes }
}

async function snapshotFileOr404(snapshot: Snapshot, pathname: string, version: number) {
  const file = snapshot.getFile(pathname)
  if (!file) throw new ApiError(404, { message: 'file not found in snapshot', version, pathname })
  return file
}

/** POST /project/:id/restore_file — re-add a deleted file next to its old location (unique name on clash). */
export async function restoreFileFromV2(env: Env, store: HistoryStore, userId: ObjectId, version: number, pathname: string): Promise<Restored> {
  const projectId = store.projectId
  const snapshot = await store.snapshotAtVersion(version)
  const file = await snapshotFileOr404(snapshot, pathname, version)
  const origin: Origin = { kind: 'file-restore', path: pathname, version, timestamp: snapshot.getTimestamp()?.toISOString() }
  const ctx: Ctx = { env, projectId, userId, emit: true, origin }
  const tree = await loadTree(env.DB, projectId)
  const { dirname, basename } = dirAndBase(pathname)
  const folderId = await mkdirp(ctx, tree, tree.root.id, dirname)
  const name = uniqueRestoreName(tree, folderId, basename)
  const content = await readSnapshotFile(store, file)
  // FileSystemImportManager.addEntity: doc vs file by FileTypeManager.getType (as for uploads)
  const kind = classifyUpload(name, await content.bytes(), null)
  if (!kind.binary) {
    const doc = await addDoc(ctx, tree, folderId, name, textToLines(kind.text), 'upload')
    return { _id: doc._id, type: 'doc' }
  }
  await ensureProjectBlob(env, projectId, content.hash, content.byteLength)
  const f = await addFileWithHash(ctx, tree, folderId, name, content.hash, content.byteLength, 'upload')
  return { _id: f._id, type: 'file' }
}

/** RestoreManager._revertSingleFile */
async function revertSingleFile(env: Env, store: HistoryStore, ctx: Ctx, tree: Tree, rootDocId: string | null, snapshot: Snapshot, pathname: string, version: number): Promise<Restored> {
  const snapshotFile = await snapshotFileOr404(snapshot, pathname, version)
  const { dirname, basename } = dirAndBase(pathname)
  const existing = tree.findByPath(pathname)
  if (existing && existing.type !== 'doc' && existing.type !== 'file') throw new ApiError(400, { message: 'unexpected file type', type: existing.type })

  const metadata = snapshotFile.getMetadata()
  const isLinkedFile = !!metadata && 'provider' in metadata
  const content = await readSnapshotFile(store, snapshotFile)
  const asDoc = !isLinkedFile && content.text != null && isEditable(content.text)

  if (existing?.type === 'doc' && asDoc) {
    const stub = historyDO(await projectDO(env, ctx.projectId))
    await stub.setDocLines(existing.id, content.text!.split('\n'), ctx.userId, ctx.origin!.kind, ctx.origin)
    return { _id: existing.id, type: 'doc' }
  }
  if (existing?.type === 'file' && !asDoc && existing.hash === content.hash) return { _id: existing.id, type: 'file' }

  let hadDeletedRootFile = false
  if (existing) {
    await deleteEntity(ctx, tree, existing.id, existing.type, 'editor')
    hadDeletedRootFile = existing.id === rootDocId
  }
  const parentFolderId = await mkdirp(ctx, tree, tree.root.id, dirname)
  if (asDoc) {
    const doc = await addDoc(ctx, tree, parentFolderId, basename, content.text!.split('\n'), 'editor')
    if (hadDeletedRootFile) {
      await env.DB.prepare('UPDATE projects SET root_doc_id = ? WHERE id = ?').bind(doc._id, ctx.projectId).run()
      await emitToRoom(env, ctx.projectId, 'rootDocUpdated', doc._id)
    }
    return { _id: doc._id, type: 'doc' }
  }
  await ensureProjectBlob(env, ctx.projectId, content.hash, content.byteLength)
  const f = await addFileWithHash(ctx, tree, parentFolderId, basename, content.hash, content.byteLength, 'upload', isLinkedFile ? metadata : null)
  return { _id: f._id, type: 'file' }
}

/** POST /project/:id/revert_file */
export async function revertFile(env: Env, store: HistoryStore, userId: ObjectId, version: number, pathname: string): Promise<Restored> {
  const snapshot = await store.snapshotAtVersion(version)
  const origin: Origin = { kind: 'file-restore', path: pathname, version, timestamp: snapshot.getTimestamp()?.toISOString() }
  const ctx: Ctx = { env, projectId: store.projectId, userId, emit: true, origin }
  const project = await getProject(env.DB, store.projectId)
  const tree = await loadTree(env.DB, store.projectId)
  return revertSingleFile(env, store, ctx, tree, project?.root_doc_id ?? null, snapshot, pathname, version)
}

/** POST /project/:id/revert-project */
export async function revertProject(env: Env, store: HistoryStore, userId: ObjectId, version: number) {
  const snapshot = await store.snapshotAtVersion(version)
  const pathsAtPastVersion = snapshot.getFilePathnames()
  const origin: Origin = { kind: 'project-restore', version, timestamp: snapshot.getTimestamp()?.toISOString() }
  const ctx: Ctx = { env, projectId: store.projectId, userId, emit: true, origin }
  const project = await getProject(env.DB, store.projectId)
  const tree = await loadTree(env.DB, store.projectId)
  const reverted: Array<{ id: string; type: 'doc' | 'file'; path: string }> = []
  for (const pathname of pathsAtPastVersion) {
    const res = await revertSingleFile(env, store, ctx, tree, project?.root_doc_id ?? null, snapshot, pathname, version)
    reverted.push({ id: res._id, type: res.type, path: pathname })
  }
  // delete files that were not present at the reverted version
  const past = new Set(pathsAtPastVersion)
  for (const e of tree.all()) {
    if (e.type === 'folder' || !tree.byId.has(e.id)) continue
    const path = tree.path(e.id)
    if (!past.has(path)) await deleteEntity(ctx, tree, e.id, e.type, 'editor')
  }
  return reverted
}

/** GET /project/:id/version/:version/zip — the project as it was at a version. */
export async function zipOfVersion(store: HistoryStore, version: number): Promise<Uint8Array> {
  const snapshot = await store.snapshotAtVersion(version)
  const files: Record<string, Uint8Array> = {}
  for (const pathname of snapshot.getFilePathnames()) {
    const content = await readSnapshotFile(store, snapshot.getFile(pathname)!, false)
    files[pathname] = await content.bytes()
  }
  return zipSync(files, { level: 6 })
}
