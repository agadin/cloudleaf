/** Project / file-tree mutations shared by routes, uploads, clone and zip import. D1 + R2 + ProjectDO + room emits. */
import type { Env, ObjectId, SessionUser } from '../contracts'
import { R2Keys } from '../contracts'
import { gitBlobHash } from '../lib/hash'
import { newObjectId } from '../lib/ids'
import type { EntityRow } from './db'
import { emitToRoom, projectDO } from './do'
import { isCleanFilename, MAX_ENTITIES_PER_PROJECT } from './names'
import { fileView, loadTree, type Tree } from './project-store'
// History: file-tree changes → history change log (ProjectDO.recordHistoryChange)
import { historyDO, recordAddFile, recordMoves, recordRemoves, registerDocBlob, type Origin } from '../history/hooks'

export class ApiError extends Error {
  constructor(public status: number, public body: unknown = null) {
    super(typeof body === 'string' ? body : `api error ${status}`)
  }
}

export function validateProjectName(name: unknown): string {
  if (typeof name !== 'string' || name.trim() === '') throw new ApiError(400, { message: 'Project name cannot be blank' })
  const n = name.trim()
  if (n.length > 150) throw new ApiError(400, { message: 'Project name is too long' })
  if (n.includes('/')) throw new ApiError(400, { message: 'Project name cannot contain / characters' })
  if (n.includes('\\')) throw new ApiError(400, { message: 'Project name cannot contain \\ characters' })
  return n
}

export interface Ctx {
  env: Env
  projectId: ObjectId
  userId: ObjectId | null
  /** Whether to broadcast socket events (false while building a brand-new project). */
  emit: boolean
  /** History origin recorded on the changes this op makes (restores: file-restore / project-restore). */
  origin?: Origin
}

async function emit(ctx: Ctx, event: string, ...args: unknown[]) {
  if (ctx.emit) await emitToRoom(ctx.env, ctx.projectId, event, ...args)
}

export async function bumpVersion(env: Env, projectId: string, userId: string | null) {
  await env.DB.prepare('UPDATE projects SET version = version + 1, last_updated = ?, last_updated_by = COALESCE(?, last_updated_by) WHERE id = ?')
    .bind(Date.now(), userId, projectId)
    .run()
}

/** Structure changed: bump Project.version + lastUpdated (skipped while building a new project). */
async function bump(ctx: Ctx) {
  if (ctx.emit) await bumpVersion(ctx.env, ctx.projectId, ctx.userId)
}

export async function createProjectRow(
  env: Env,
  owner: SessionUser,
  name: string,
  attrs: { compiler?: string; imageName?: string | null; spellCheckLanguage?: string; description?: string } = {},
): Promise<{ projectId: string; rootFolderId: string }> {
  const projectId = newObjectId()
  const rootFolderId = newObjectId()
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO projects (id, name, owner_id, compiler, image_name, spell_check_language, description, created, last_updated, last_updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(projectId, name, owner.id, attrs.compiler ?? 'pdflatex', attrs.imageName ?? null, attrs.spellCheckLanguage ?? 'en_US', attrs.description ?? '', now, now, owner.id),
    env.DB.prepare(`INSERT INTO entities (id, project_id, type, name, parent_id, created) VALUES (?, ?, 'folder', 'rootFolder', NULL, ?)`).bind(rootFolderId, projectId, now),
  ])
  return { projectId, rootFolderId }
}

function checkNewChild(tree: Tree, parentId: string, name: string) {
  if (!isCleanFilename(name)) throw new ApiError(400, 'invalid_file_name')
  if (!tree.folder(parentId)) throw new ApiError(404, 'folder_not_found')
  if (tree.childNamed(parentId, name)) throw new ApiError(400, 'file_already_exists')
  if (tree.count() + 1 > MAX_ENTITIES_PER_PROJECT) throw new ApiError(400, 'project_has_too_many_files')
}

function insertEntity(tree: Tree, row: EntityRow) {
  tree.byId.set(row.id, row)
  const list = tree.children.get(row.parent_id!) ?? []
  list.push(row)
  tree.children.set(row.parent_id!, list)
}

export async function addDoc(ctx: Ctx, tree: Tree, parentId: string, name: string, lines: string[], source = 'editor') {
  checkNewChild(tree, parentId, name)
  const id = newObjectId()
  const row: EntityRow = { id, project_id: ctx.projectId, type: 'doc', name, parent_id: parentId, hash: null, size: null, created: Date.now(), linked_file_data_json: null, deleted: 0, deleted_at: null }
  await ctx.env.DB.prepare('INSERT INTO entities (id, project_id, type, name, parent_id, created) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, ctx.projectId, 'doc', name, parentId, row.created)
    .run()
  insertEntity(tree, row)
  const stub = await projectDO(ctx.env, ctx.projectId)
  await historyDO(stub).createDoc(id, lines, ctx.userId, ctx.origin)
  await registerDocBlob(ctx.env, ctx.projectId, lines) // [history] doc blob referenced by the add-file change
  await bump(ctx)
  const doc = { _id: id, name }
  await emit(ctx, 'reciveNewDoc', parentId, doc, source, ctx.userId)
  return doc
}

export async function addFolder(ctx: Ctx, tree: Tree, parentId: string, name: string) {
  checkNewChild(tree, parentId, name)
  const id = newObjectId()
  const row: EntityRow = { id, project_id: ctx.projectId, type: 'folder', name, parent_id: parentId, hash: null, size: null, created: Date.now(), linked_file_data_json: null, deleted: 0, deleted_at: null }
  await ctx.env.DB.prepare('INSERT INTO entities (id, project_id, type, name, parent_id, created) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, ctx.projectId, 'folder', name, parentId, row.created)
    .run()
  insertEntity(tree, row)
  await bump(ctx)
  const folder = { _id: id, name, docs: [], fileRefs: [], folders: [] }
  await emit(ctx, 'reciveNewFolder', parentId, folder, ctx.userId)
  return folder
}

/** File content handed to the blob store: bytes, or a Blob (upload) that is hashed and stored as a stream. */
export type BlobData = Uint8Array | Blob

const byteSize = (data: BlobData) => (data instanceof Uint8Array ? data.byteLength : data.size)

/** git blob sha1 of a Blob, streamed through crypto.DigestStream (no extra in-memory copy). */
export async function gitBlobHashOfBlob(blob: Blob): Promise<string> {
  const ds = new crypto.DigestStream('SHA-1')
  const w = ds.getWriter()
  await w.write(new TextEncoder().encode(`blob ${blob.size}\0`))
  const r = blob.stream().getReader()
  for (;;) {
    const { done, value } = await r.read()
    if (done) break
    await w.write(value)
  }
  await w.close()
  return [...new Uint8Array(await ds.digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** Store content in R2 under its git blob hash (idempotent) and register the project reference. */
export async function putBlob(env: Env, projectId: string, data: BlobData): Promise<string> {
  const hash = data instanceof Uint8Array ? await gitBlobHash(data) : await gitBlobHashOfBlob(data)
  const key = R2Keys.blob(hash)
  if (!(await env.BLOBS.head(key))) await env.BLOBS.put(key, data)
  await env.DB.prepare('INSERT OR IGNORE INTO project_blobs (project_id, hash, byte_length) VALUES (?, ?, ?)').bind(projectId, hash, byteSize(data)).run()
  return hash
}

export async function addFileWithHash(ctx: Ctx, tree: Tree, parentId: string, name: string, hash: string, size: number, source = 'upload', linkedFileData: unknown = null) {
  checkNewChild(tree, parentId, name)
  const id = newObjectId()
  const now = Date.now()
  const lfd = linkedFileData == null ? null : JSON.stringify(linkedFileData)
  const row: EntityRow = { id, project_id: ctx.projectId, type: 'file', name, parent_id: parentId, hash, size, created: now, linked_file_data_json: lfd, deleted: 0, deleted_at: null }
  await ctx.env.DB.prepare('INSERT INTO entities (id, project_id, type, name, parent_id, hash, size, created, linked_file_data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, ctx.projectId, 'file', name, parentId, hash, size, now, lfd)
    .run()
  insertEntity(tree, row)
  await recordAddFile(ctx, await projectDO(ctx.env, ctx.projectId), tree.path(id), hash, size, linkedFileData) // [history]
  await bump(ctx)
  const file = fileView(row)
  await emit(ctx, 'reciveNewFile', parentId, file, source, linkedFileData, ctx.userId)
  return file
}

export async function addFile(ctx: Ctx, tree: Tree, parentId: string, name: string, data: BlobData, source = 'upload') {
  checkNewChild(tree, parentId, name)
  const hash = await putBlob(ctx.env, ctx.projectId, data)
  return addFileWithHash(ctx, tree, parentId, name, hash, byteSize(data), source)
}

/** EditorController.mkdirp: create missing folders along `path` (relative to `fromFolderId`), returning the last folder id. */
export async function mkdirp(ctx: Ctx, tree: Tree, fromFolderId: string, path: string): Promise<string> {
  let cur = fromFolderId
  for (const part of path.split('/').filter(p => p && p !== '.')) {
    const existing = tree.childNamed(cur, part)
    if (existing) {
      if (existing.type !== 'folder') throw new ApiError(400, 'file_already_exists')
      cur = existing.id
    } else {
      cur = (await addFolder(ctx, tree, cur, part))._id
    }
  }
  return cur
}

export async function renameEntity(ctx: Ctx, tree: Tree, entityId: string, type: string, name: string) {
  const e = tree.get(entityId)
  if (!e || e.parent_id == null || !sameType(e.type, type)) throw new ApiError(404, 'entity not found')
  if (!isCleanFilename(name)) throw new ApiError(400, 'invalid_file_name')
  if (e.name === name) return
  if (tree.childNamed(e.parent_id, name)) throw new ApiError(400, 'file_already_exists')
  const before = historyPaths(tree, entityId) // [history]
  await ctx.env.DB.prepare('UPDATE entities SET name = ? WHERE id = ?').bind(name, entityId).run()
  e.name = name
  await recordTreeMoves(ctx, tree, entityId, before) // [history]
  await bump(ctx)
  await emit(ctx, 'reciveEntityRename', entityId, name)
}

export async function moveEntity(ctx: Ctx, tree: Tree, entityId: string, type: string, folderId: string) {
  const e = tree.get(entityId)
  if (!e || e.parent_id == null || !sameType(e.type, type)) throw new ApiError(404, 'entity not found')
  if (!tree.folder(folderId)) throw new ApiError(404, 'folder_not_found')
  if (e.parent_id === folderId) return
  if (e.type === 'folder' && tree.isAncestorOrSelf(e.id, folderId)) throw new ApiError(400, 'destination folder is a child folder of me')
  if (tree.childNamed(folderId, e.name)) throw new ApiError(400, 'file_already_exists')
  const before = historyPaths(tree, entityId) // [history]
  await ctx.env.DB.prepare('UPDATE entities SET parent_id = ? WHERE id = ?').bind(folderId, entityId).run()
  const old = tree.children.get(e.parent_id) ?? []
  tree.children.set(e.parent_id, old.filter(x => x.id !== e.id))
  e.parent_id = folderId
  const list = tree.children.get(folderId) ?? []
  list.push(e)
  tree.children.set(folderId, list)
  await recordTreeMoves(ctx, tree, entityId, before) // [history]
  await bump(ctx)
  await emit(ctx, 'reciveEntityMove', entityId, folderId)
}

const sameType = (actual: string, given: string) => given === actual || (given === 'fileRef' && actual === 'file')

/** [history] current paths of the docs/files at or below an entity (folders have no history presence). */
function historyPaths(tree: Tree, entityId: string): Map<string, string> {
  return new Map(tree.subtree(entityId).filter(x => x.type !== 'folder').map(x => [x.id, tree.path(x.id)]))
}
async function recordTreeMoves(ctx: Ctx, tree: Tree, entityId: string, before: Map<string, string>) {
  if (before.size === 0) return
  const moves = [...before].map(([id, from]) => ({ from, to: tree.path(id) }))
  await recordMoves(ctx, await projectDO(ctx.env, ctx.projectId), moves)
}

export async function deleteEntity(ctx: Ctx, tree: Tree, entityId: string, type: string | null, source = 'editor') {
  const e = tree.get(entityId)
  if (!e || e.parent_id == null || (type && !sameType(e.type, type))) throw new ApiError(404, 'entity not found')
  const doomed = tree.subtree(entityId)
  // [history] record removals while the D1 entities (and so the DO's docId→path lookup) still exist:
  // ProjectDO.deleteDoc must run BEFORE the entity rows are marked deleted.
  const docs = doomed.filter(d => d.type === 'doc')
  const removedFiles = doomed.filter(d => d.type === 'file').map(d => tree.path(d.id))
  if (docs.length || removedFiles.length) {
    const stub = await projectDO(ctx.env, ctx.projectId)
    for (const d of docs) await historyDO(stub).deleteDoc(d.id, ctx.origin, ctx.userId)
    await recordRemoves(ctx, stub, removedFiles)
  }
  const now = Date.now()
  const ids = doomed.map(d => d.id)
  const stmts = []
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50)
    stmts.push(ctx.env.DB.prepare(`UPDATE entities SET deleted = 1, deleted_at = ? WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(now, ...chunk))
  }
  stmts.push(
    ctx.env.DB.prepare(
      `UPDATE projects SET root_doc_id = CASE WHEN root_doc_id IN (SELECT id FROM entities WHERE project_id = ?1 AND deleted = 1) THEN NULL ELSE root_doc_id END,
       main_bibliography_doc_id = CASE WHEN main_bibliography_doc_id IN (SELECT id FROM entities WHERE project_id = ?1 AND deleted = 1) THEN NULL ELSE main_bibliography_doc_id END
       WHERE id = ?1`,
    ).bind(ctx.projectId),
  )
  await ctx.env.DB.batch(stmts)
  for (const d of doomed) tree.byId.delete(d.id)
  tree.children.set(e.parent_id, (tree.children.get(e.parent_id) ?? []).filter(x => x.id !== e.id))
  await bump(ctx)
  await emit(ctx, 'removeEntity', entityId, source)
}

/** Upsert used by uploads: replace an existing same-name entity (FileSystemImportManager.addEntity with replace=true). */
export async function upsertUploaded(
  ctx: Ctx,
  tree: Tree,
  folderId: string,
  name: string,
  data: BlobData,
  kind: { binary: true } | { binary: false; lines: string[] },
): Promise<{ _id: string; type: 'doc' | 'file'; hash?: string }> {
  if (!tree.folder(folderId)) throw new ApiError(422, 'folder_not_found')
  const existing = tree.childNamed(folderId, name)
  if (existing?.type === 'folder') throw new ApiError(422, 'duplicate_file_name')
  if (!kind.binary) {
    if (existing?.type === 'doc') {
      const stub = await projectDO(ctx.env, ctx.projectId)
      await stub.setDocLines(existing.id, kind.lines, ctx.userId, 'upload')
      await bump(ctx)
      return { _id: existing.id, type: 'doc' }
    }
    if (existing) await deleteEntity(ctx, tree, existing.id, null, 'upload')
    const doc = await addDoc(ctx, tree, folderId, name, kind.lines, 'upload')
    return { _id: doc._id, type: 'doc' }
  }
  if (existing) await deleteEntity(ctx, tree, existing.id, null, existing.type === 'doc' ? 'convertDocToFile' : 'upload')
  const file = await addFile(ctx, tree, folderId, name, data, 'upload')
  return { _id: file._id, type: 'file', hash: file.hash }
}

export { loadTree }
