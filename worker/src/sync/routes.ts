/**
 * Folder sync API used by the Cloudleaf desktop app (desktop/, docs/DESKTOP.md).
 * Everything lives under /api/cloudleaf/sync/* behind the normal Access auth + CSRF middleware.
 *
 *   GET  /api/cloudleaf/sync/session                       → { user, csrfToken, apiVersion }
 *   GET  /api/cloudleaf/sync/projects                      → cheap (D1 only) list with a change cursor per project
 *   GET  /api/cloudleaf/sync/project/:id/manifest          → every entity: path, type, id, hash (git blob sha1), doc version
 *   GET  /api/cloudleaf/sync/project/:id/doc/:docId        → doc text (headers X-Cloudleaf-Hash / -Version)
 *   GET  /api/cloudleaf/sync/project/:id/file/:fileId      → file bytes
 *   PUT  /api/cloudleaf/sync/project/:id/doc/:docId?baseHash=  body = new text → OT-safe update (409 if stale)
 *   POST /api/cloudleaf/sync/projects            {name, id?}          → create an EMPTY project (id reused across replicas)
 *   POST /api/cloudleaf/sync/project/:id/settings {name?, compiler?, rootDocPath?} → project metadata
 *   POST /api/cloudleaf/sync/project/:id/upload?path=&baseHash=  body = bytes → create or replace at path
 *        (&hash=<sha1> with an empty body: create from a blob this user already has in R2; 412 need_bytes otherwise)
 *   POST /api/cloudleaf/sync/project/:id/folder   {path}                → mkdir -p
 *   POST /api/cloudleaf/sync/project/:id/move     {id, path}            → rename and/or move (mkdir -p target)
 *   POST /api/cloudleaf/sync/project/:id/delete   {id, baseHash?}       → delete (409 if changed / folder not empty)
 *
 * Content hashes: files → entities.hash; docs → gitBlobHash(lines.join('\n')) (lib/hash.ts), so the desktop
 * compares with the git blob sha1 of the bytes on disk. Writes are tagged with history origin {kind:'folder-sync'}.
 */
import type { Env, ObjectId, ProjectDORpc } from '../contracts'
import { csrfTokenFor } from '../api/auth'
import { authMode } from '../auth/mode'
import { SESSION_COOKIE } from '../auth/store'
import { projectDO } from '../api/do'
import { isHexId, jsonBody, requireProject, router, type C } from '../api/http'
import { classifyUpload, isCleanPath, isTextFilename, isValidRootDocName, MAX_UPLOAD_SIZE, textToLines } from '../api/names'
import { addDoc, addFile, addFileWithHash, ApiError, deleteEntity, mkdirp, moveEntity, renameEntity, validateProjectName, type Ctx } from '../api/ops'
import { newObjectId } from '../lib/ids'
import { R2Keys } from '../contracts'
import { loadTree, type Tree } from '../api/project-store'
import { serveBlob } from '../api/routes/tree'
import type { Origin } from '../project-do/history'
import { gitBlobHash } from '../lib/hash'

export const SYNC_API_VERSION = 1
export const SYNC_ORIGIN: Origin = { kind: 'folder-sync' }
const SOURCE = 'folder-sync'

/** ProjectDO with the folder-sync RPC (see ProjectDO.setDocLinesIfHash). */
type SyncProjectDO = ProjectDORpc & {
  setDocLinesIfHash(
    docId: ObjectId, lines: string[], baseHash: string, userId: ObjectId | null, source: string, origin?: Origin,
  ): Promise<{ ok: boolean; hash: string; version: number } | null>
}
const syncDO = async (env: Env, projectId: string) => (await projectDO(env, projectId)) as unknown as SyncProjectDO

export const syncApp = router()

const P = '/api/cloudleaf/sync'
const ctxOf = (c: C, projectId: string): Ctx => ({ env: c.env, projectId, userId: c.var.user.id, emit: true, origin: SYNC_ORIGIN })
const conflict = (c: C, body: Record<string, unknown>) => c.json({ error: 'conflict', ...body }, 409)
const isSha = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s)

/** Normalises a sync path ("a/b/c.tex", no leading slash) or throws 400. */
function cleanPath(p: unknown): string {
  if (typeof p !== 'string') throw new ApiError(400, { error: 'bad_path' })
  const path = p.split('/').filter(Boolean).join('/')
  if (!path || !isCleanPath(path)) throw new ApiError(400, { error: 'bad_path' })
  return path
}
const splitPath = (path: string) => {
  const i = path.lastIndexOf('/')
  return { dir: i < 0 ? '' : path.slice(0, i), name: i < 0 ? path : path.slice(i + 1) }
}

/** Map api errors that mean "the tree is not what you expected" to 409 so the client re-plans. */
async function treeOp<T>(c: C, fn: () => Promise<T>): Promise<T | Response> {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof ApiError && (e.body === 'file_already_exists' || e.body === 'folder_not_found' || e.body === 'entity not found'))
      return conflict(c, { reason: e.body })
    if (e instanceof ApiError && e.body === 'project_has_too_many_files') throw new ApiError(400, { error: 'too_many_files' })
    if (e instanceof ApiError && e.body === 'invalid_file_name') throw new ApiError(400, { error: 'bad_path' })
    throw e
  }
}

// ---------- session ----------
syncApp.get(`${P}/session`, async c => {
  const u = c.var.user
  // authCookies (docs/AUTH.md): the cookie(s) a client must keep to stay signed in — the desktop app
  // stores only these. Password mode: the session cookie; Access: CF_Authorization; dev login: none.
  const mode = authMode(c.env)
  const authCookies = mode === 'password' ? [SESSION_COOKIE] : c.env.ACCESS_AUD ? ['CF_Authorization'] : []
  return c.json({ apiVersion: SYNC_API_VERSION, user: { id: u.id, email: u.email }, csrfToken: await csrfTokenFor(c.env, u.id), authCookies })
})

// ---------- projects (polled every few seconds: D1 only, never wakes a ProjectDO) ----------
syncApp.get(`${P}/projects`, async c => {
  const userId = c.var.user.id
  const rs = await c.env.DB.prepare(
    `SELECT p.id, p.name, p.version, p.last_updated, COALESCE(sc.seq, 0) AS doc_seq,
            COALESCE(s.archived, 0) AS archived, COALESCE(s.trashed, 0) AS trashed,
            CASE WHEN p.owner_id = ?1 THEN 'owner' ELSE m.privilege END AS access
     FROM projects p
     LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = ?1 AND m.pending = 0
     LEFT JOIN project_user_state s ON s.project_id = p.id AND s.user_id = ?1
     LEFT JOIN sync_doc_cursor sc ON sc.project_id = p.id
     WHERE p.deleted_at IS NULL AND (p.owner_id = ?1 OR m.user_id IS NOT NULL)
     ORDER BY p.name COLLATE NOCASE`,
  )
    .bind(userId)
    .all<{ id: string; name: string; version: number; last_updated: number; doc_seq: number; archived: number; trashed: number; access: string }>()
  return c.json({
    projects: rs.results.map(r => ({
      id: r.id,
      name: r.name,
      access: r.access,
      canWrite: r.access === 'owner' || r.access === 'readAndWrite',
      archived: !!r.archived,
      trashed: !!r.trashed,
      lastUpdated: r.last_updated,
      // opaque to clients: changes whenever the tree (version) or any doc text (doc_seq, ~10 s debounce) changes
      cursor: `${r.version}.${r.doc_seq}`,
    })),
  })
})

// ---------- manifest ----------
syncApp.get(`${P}/project/:id{[0-9a-f]+}/manifest`, async c => {
  const id = c.req.param('id')
  const { project, level } = await requireProject(c, id, 'read')
  const cur = await c.env.DB.prepare('SELECT seq FROM sync_doc_cursor WHERE project_id = ?').bind(id).first<{ seq: number }>()
  const [tree, docs] = await Promise.all([loadTree(c.env.DB, id), syncDO(c.env, id).then(s => s.getAllDocs())])
  const entries: Array<{ id: string; type: 'doc' | 'file' | 'folder'; path: string; hash?: string; size?: number; version?: number }> = []
  for (const e of tree.all()) {
    if (e.parent_id == null) continue
    const path = tree.path(e.id)
    if (e.type === 'folder') entries.push({ id: e.id, type: 'folder', path })
    else if (e.type === 'file') entries.push({ id: e.id, type: 'file', path, hash: e.hash ?? undefined, size: e.size ?? undefined })
    else {
      const d = docs[e.id]
      const text = d ? d.lines.join('\n') : ''
      entries.push({ id: e.id, type: 'doc', path, hash: await gitBlobHash(text), size: new TextEncoder().encode(text).byteLength, version: d?.version ?? 0 })
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return c.json({
    projectId: id,
    name: project.name,
    access: level,
    canWrite: level === 'owner' || level === 'readAndWrite',
    cursor: `${project.version}.${cur?.seq ?? 0}`,
    rootFolderId: tree.root.id,
    compiler: project.compiler,
    rootDocPath: project.root_doc_id && tree.get(project.root_doc_id) ? tree.path(project.root_doc_id) : null,
    entries,
  })
})

// ---------- content ----------
syncApp.get(`${P}/project/:id{[0-9a-f]+}/doc/:docId{[0-9a-f]+}`, async c => {
  const { id, docId } = c.req.param()
  await requireProject(c, id, 'read')
  const e = await c.env.DB.prepare("SELECT 1 FROM entities WHERE id = ? AND project_id = ? AND type = 'doc' AND deleted = 0").bind(docId, id).first()
  if (!e) return c.json({ error: 'not_found' }, 404)
  const doc = await (await syncDO(c.env, id)).getDoc(docId)
  const text = doc ? doc.lines.join('\n') : ''
  return c.body(text, 200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Cloudleaf-Hash': await gitBlobHash(text),
    'X-Cloudleaf-Version': String(doc?.version ?? 0),
  })
})

syncApp.get(`${P}/project/:id{[0-9a-f]+}/file/:fileId{[0-9a-f]+}`, async c => {
  const { id, fileId } = c.req.param()
  await requireProject(c, id, 'read')
  const e = await c.env.DB.prepare("SELECT hash FROM entities WHERE id = ? AND project_id = ? AND type = 'file' AND deleted = 0")
    .bind(fileId, id)
    .first<{ hash: string }>()
  if (!e?.hash) return c.json({ error: 'not_found' }, 404)
  return serveBlob(c, e.hash, { 'Cache-Control': 'no-store' })
})

// ---------- writes ----------

/** Doc text update through ProjectDO (OT: open editors see it live). 409 unless the doc still hashes to baseHash. */
syncApp.put(`${P}/project/:id{[0-9a-f]+}/doc/:docId{[0-9a-f]+}`, async c => {
  const { id, docId } = c.req.param()
  await requireProject(c, id, 'write')
  const baseHash = c.req.query('baseHash')
  if (!isSha(baseHash)) throw new ApiError(400, { error: 'baseHash required' })
  const e = await c.env.DB.prepare("SELECT 1 FROM entities WHERE id = ? AND project_id = ? AND type = 'doc' AND deleted = 0").bind(docId, id).first()
  if (!e) return conflict(c, { reason: 'gone' })
  const bytes = new Uint8Array(await c.req.arrayBuffer())
  const kind = classifyUpload('x.tex', bytes, 'doc')
  if (kind.binary) throw new ApiError(400, { error: 'not_text' })
  const res = await (await syncDO(c.env, id)).setDocLinesIfHash(docId, textToLines(kind.text), baseHash, c.var.user.id, SOURCE, SYNC_ORIGIN)
  if (!res) return conflict(c, { reason: 'gone' })
  if (!res.ok) return conflict(c, { reason: 'stale', hash: res.hash, version: res.version })
  return c.json({ id: docId, type: 'doc', hash: res.hash, version: res.version })
})

async function currentHash(env: Env, projectId: string, tree: Tree, entityId: string): Promise<string | null> {
  const e = tree.get(entityId)
  if (!e) return null
  if (e.type === 'file') return e.hash
  if (e.type !== 'doc') return null
  const d = await (await syncDO(env, projectId)).getDoc(entityId)
  return gitBlobHash(d ? d.lines.join('\n') : '')
}

/**
 * Create (no baseHash) or replace (baseHash = hash the client last saw there) the entity at `path`.
 * Doc vs binary is decided like an upload (FileTypeManager rules). Missing parent folders are created.
 */
syncApp.post(`${P}/project/:id{[0-9a-f]+}/upload`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'write')
  const path = cleanPath(c.req.query('path'))
  const baseHash = c.req.query('baseHash') || null
  if (baseHash != null && !isSha(baseHash)) throw new ApiError(400, { error: 'bad baseHash' })
  const byHash = c.req.query('hash') || null
  if (byHash != null && !isSha(byHash)) throw new ApiError(400, { error: 'bad hash' })
  let known: { byte_length: number } | null = null
  if (byHash && isTextFilename(cleanPath(c.req.query('path')))) {
    // text names must be classified from their bytes (they may become docs)
    return c.json({ error: 'need_bytes' }, 412)
  }
  if (byHash) {
    // binary transfer by hash: only blobs already referenced by a project this user owns or is a member of
    known = await c.env.DB.prepare(
      `SELECT pb.byte_length FROM project_blobs pb JOIN projects p ON p.id = pb.project_id
       LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = ?2 AND m.pending = 0
       WHERE pb.hash = ?1 AND (p.owner_id = ?2 OR m.user_id IS NOT NULL) LIMIT 1`,
    ).bind(byHash, c.var.user.id).first<{ byte_length: number }>()
    if (!known || !(await c.env.BLOBS.head(R2Keys.blob(byHash)))) return c.json({ error: 'need_bytes' }, 412)
  }
  const len = Number(c.req.header('content-length') ?? '0')
  if (len > MAX_UPLOAD_SIZE) return c.json({ error: 'file_too_large' }, 413)
  const bytes = byHash ? new Uint8Array() : new Uint8Array(await c.req.arrayBuffer())
  if (bytes.byteLength > MAX_UPLOAD_SIZE) return c.json({ error: 'file_too_large' }, 413)
  const { dir, name } = splitPath(path)
  const tree = await loadTree(c.env.DB, id)
  const ctx = ctxOf(c, id)
  return treeOp(c, async () => {
    const existingAtPath = tree.findByPath(path)
    if (existingAtPath?.type === 'folder') return conflict(c, { reason: 'is_folder' })
    if (existingAtPath) {
      const cur = await currentHash(c.env, id, tree, existingAtPath.id)
      if (baseHash == null) return conflict(c, { reason: 'exists', id: existingAtPath.id, type: existingAtPath.type, hash: cur })
      if (cur !== baseHash) return conflict(c, { reason: 'stale', id: existingAtPath.id, type: existingAtPath.type, hash: cur })
    } else if (baseHash != null) {
      return conflict(c, { reason: 'gone' })
    }
    const folderId = dir ? await mkdirp(ctx, tree, tree.root.id, dir) : tree.root.id
    if (byHash && known) {
      // by-hash creates are always binary files (docs are small and are sent as text)
      if (existingAtPath) await deleteEntity(ctx, tree, existingAtPath.id, null, SOURCE)
      await c.env.DB.prepare('INSERT OR IGNORE INTO project_blobs (project_id, hash, byte_length) VALUES (?, ?, ?)').bind(id, byHash, known.byte_length).run()
      const f = await addFileWithHash(ctx, tree, folderId, name, byHash, known.byte_length, SOURCE)
      return c.json({ id: f._id, type: 'file', path, hash: byHash })
    }
    const kind = classifyUpload(name, bytes, existingAtPath?.type ?? null)
    if (existingAtPath?.type === 'doc' && !kind.binary) {
      const res = await (await syncDO(c.env, id)).setDocLinesIfHash(existingAtPath.id, textToLines(kind.text), baseHash!, c.var.user.id, SOURCE, SYNC_ORIGIN)
      if (!res?.ok) return conflict(c, { reason: 'stale', hash: res?.hash ?? null })
      return c.json({ id: existingAtPath.id, type: 'doc', path, hash: res.hash, version: res.version })
    }
    if (existingAtPath) await deleteEntity(ctx, tree, existingAtPath.id, null, SOURCE)
    if (kind.binary) {
      const f = await addFile(ctx, tree, folderId, name, bytes, SOURCE)
      return c.json({ id: f._id, type: 'file', path, hash: f.hash })
    }
    const lines = textToLines(kind.text)
    const d = await addDoc(ctx, tree, folderId, name, lines, SOURCE)
    return c.json({ id: d._id, type: 'doc', path, hash: await gitBlobHash(lines.join('\n')), version: 0 })
  })
})

syncApp.post(`${P}/project/:id{[0-9a-f]+}/folder`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'write')
  const path = cleanPath((await jsonBody(c)).path)
  const tree = await loadTree(c.env.DB, id)
  return treeOp(c, async () => {
    const folderId = await mkdirp(ctxOf(c, id), tree, tree.root.id, path)
    return c.json({ id: folderId, type: 'folder', path })
  })
})

/** Rename and/or move an entity to `path` (parents created). 409 if the target exists or the entity is gone. */
syncApp.post(`${P}/project/:id{[0-9a-f]+}/move`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'write')
  const b = await jsonBody(c)
  if (!isHexId(b.id)) throw new ApiError(400, { error: 'id required' })
  const path = cleanPath(b.path)
  const tree = await loadTree(c.env.DB, id)
  const ctx = ctxOf(c, id)
  return treeOp(c, async () => {
    const e = tree.get(b.id)
    if (!e || e.parent_id == null) return conflict(c, { reason: 'gone' })
    if (b.baseHash != null) {
      if (!isSha(b.baseHash)) throw new ApiError(400, { error: 'bad baseHash' })
      if ((await currentHash(c.env, id, tree, e.id)) !== b.baseHash) return conflict(c, { reason: 'stale' })
    }
    if (tree.path(e.id) === path) return c.json({ id: e.id, type: e.type, path })
    if (tree.findByPath(path)) return conflict(c, { reason: 'exists' })
    const { dir, name } = splitPath(path)
    const folderId = dir ? await mkdirp(ctx, tree, tree.root.id, dir) : tree.root.id
    if (e.type === 'folder' && tree.isAncestorOrSelf(e.id, folderId)) throw new ApiError(400, { error: 'cannot move a folder into itself' })
    if (e.parent_id !== folderId && !tree.childNamed(folderId, e.name)) {
      await moveEntity(ctx, tree, e.id, e.type, folderId)
      await renameEntity(ctx, tree, e.id, e.type, name)
    } else {
      await renameEntity(ctx, tree, e.id, e.type, name)
      await moveEntity(ctx, tree, e.id, e.type, folderId)
    }
    return c.json({ id: e.id, type: e.type, path: tree.path(e.id) })
  })
})

/** Delete a doc/file (only if it still hashes to baseHash, when given) or an EMPTY folder. */
syncApp.post(`${P}/project/:id{[0-9a-f]+}/delete`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'write')
  const b = await jsonBody(c)
  if (!isHexId(b.id)) throw new ApiError(400, { error: 'id required' })
  const tree = await loadTree(c.env.DB, id)
  return treeOp(c, async () => {
    const e = tree.get(b.id)
    if (!e || e.parent_id == null) return c.json({ id: b.id, deleted: true, already: true })
    if (e.type === 'folder') {
      if (tree.kids(e.id).length > 0) return conflict(c, { reason: 'not_empty' })
    } else if (b.baseHash != null) {
      if (!isSha(b.baseHash)) throw new ApiError(400, { error: 'bad baseHash' })
      const cur = await currentHash(c.env, id, tree, e.id)
      if (cur !== b.baseHash) return conflict(c, { reason: 'stale', hash: cur })
    }
    await deleteEntity(ctxOf(c, id), tree, e.id, null, SOURCE)
    return c.json({ id: e.id, deleted: true })
  })
})

// ---------- projects: create + metadata (peer sync between a local Cloudleaf and the cloud) ----------

/** Create an empty project (just the root folder). `id` lets replicas share one project id. */
syncApp.post(`${P}/projects`, async c => {
  const b = await jsonBody(c)
  const name = validateProjectName(b.name)
  const id = b.id == null ? newObjectId() : b.id
  if (!isHexId(id)) throw new ApiError(400, { error: 'bad id' })
  const existing = await c.env.DB.prepare('SELECT owner_id, deleted_at FROM projects WHERE id = ?').bind(id).first<{ owner_id: string; deleted_at: number | null }>()
  if (existing) return conflict(c, { reason: 'exists', mine: existing.owner_id === c.var.user.id, deleted: existing.deleted_at != null })
  const now = Date.now()
  const compiler = ['pdflatex', 'latex', 'xelatex', 'lualatex'].includes(b.compiler) ? b.compiler : 'pdflatex'
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO projects (id, name, owner_id, compiler, spell_check_language, created, last_updated, last_updated_by)
       VALUES (?, ?, ?, ?, 'en_US', ?, ?, ?)`,
    ).bind(id, name, c.var.user.id, compiler, now, now, c.var.user.id),
    c.env.DB.prepare(`INSERT INTO entities (id, project_id, type, name, parent_id, created) VALUES (?, ?, 'folder', 'rootFolder', NULL, ?)`).bind(newObjectId(), id, now),
  ])
  return c.json({ id, name })
})

const COMPILERS = ['pdflatex', 'latex', 'xelatex', 'lualatex']

/** Name (owner only), compiler, root doc by path. Emits the same room events as the editor's settings route. */
syncApp.post(`${P}/project/:id{[0-9a-f]+}/settings`, async c => {
  const id = c.req.param('id')
  const { project } = await requireProject(c, id, 'write')
  const b = await jsonBody(c)
  const emits: Array<[string, unknown]> = []
  const set = async (col: 'name' | 'compiler' | 'root_doc_id', val: string | null, event: string) => {
    await c.env.DB.prepare(`UPDATE projects SET ${col} = ? WHERE id = ?`).bind(val, id).run()
    emits.push([event, val])
  }
  if (b.name != null && b.name !== project.name) {
    if (project.owner_id !== c.var.user.id) throw new ApiError(403, { error: 'only the owner can rename' })
    await set('name', validateProjectName(b.name), 'projectNameUpdated')
  }
  if (b.compiler != null && b.compiler !== project.compiler) {
    if (!COMPILERS.includes(b.compiler)) throw new ApiError(400, { error: 'invalid compiler' })
    await set('compiler', b.compiler, 'compilerUpdated')
  }
  if (b.rootDocPath !== undefined) {
    let docId: string | null = null
    if (b.rootDocPath) {
      const tree = await loadTree(c.env.DB, id)
      const doc = tree.findByPath(cleanPath(b.rootDocPath))
      if (!doc || doc.type !== 'doc' || !isValidRootDocName(doc.name)) return conflict(c, { reason: 'invalid root doc' })
      docId = doc.id
    }
    if (docId !== project.root_doc_id) await set('root_doc_id', docId, 'rootDocUpdated')
  }
  if (emits.length) {
    const stub = await projectDO(c.env, id)
    for (const [ev, v] of emits) await stub.emitToRoom(ev, v)
  }
  return c.json({ ok: true })
})
