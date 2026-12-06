/** File tree CRUD, uploads, blobs and file downloads (Overleaf web API shapes). */
import { R2Keys } from '../../contracts'
import { verifyPath } from '../../lib/sign'
import { isHexId, jsonBody, opCtx, requireProject, router, type C } from '../http'
import { classifyUpload, isCleanFilename, isCleanPath, isTextFilename, MAX_TEXT_FILE_SIZE, MAX_UPLOAD_SIZE, nameIsAcceptableLength, textToLines, type UploadType } from '../names'
import { addDoc, addFolder, ApiError, deleteEntity, mkdirp, moveEntity, renameEntity, upsertUploaded } from '../ops'
import { loadTree } from '../project-store'

export const treeApp = router()

const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'

function parentOrRoot(tree: Awaited<ReturnType<typeof loadTree>>, id: unknown) {
  if (id == null || id === '') return tree.root.id
  if (!isHexId(id)) throw new ApiError(400)
  return id
}

treeApp.post('/project/:id{[0-9a-f]+}/doc', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'write')
  const b = await jsonBody(c)
  if (!nameIsAcceptableLength(b.name)) throw new ApiError(400)
  const tree = await loadTree(c.env.DB, id)
  try {
    return c.json(await addDoc(opCtx(c, id), tree, parentOrRoot(tree, b.parent_folder_id), b.name, [''], 'editor'))
  } catch (e) {
    if (e instanceof ApiError && e.body === 'project_has_too_many_files') throw new ApiError(400, 'You have too many files in this project (limit 2000)')
    throw e
  }
})

treeApp.post('/project/:id{[0-9a-f]+}/folder', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'write')
  const b = await jsonBody(c)
  if (!nameIsAcceptableLength(b.name)) throw new ApiError(400)
  const tree = await loadTree(c.env.DB, id)
  return c.json(await addFolder(opCtx(c, id), tree, parentOrRoot(tree, b.parent_folder_id), b.name))
})

const ENTITY_TYPES = new Set(['doc', 'file', 'folder', 'fileRef'])

treeApp.post('/project/:id{[0-9a-f]+}/:type/:entityId/rename', async c => {
  const { id, type, entityId } = c.req.param()
  if (!ENTITY_TYPES.has(type) || !isHexId(entityId)) throw new ApiError(404)
  await requireProject(c, id, 'write')
  const b = await jsonBody(c)
  if (!nameIsAcceptableLength(b.name)) throw new ApiError(400)
  const tree = await loadTree(c.env.DB, id)
  await renameEntity(opCtx(c, id), tree, entityId, type, b.name)
  return c.body(null, 204)
})

treeApp.post('/project/:id{[0-9a-f]+}/:type/:entityId/move', async c => {
  const { id, type, entityId } = c.req.param()
  if (!ENTITY_TYPES.has(type) || !isHexId(entityId)) throw new ApiError(404)
  await requireProject(c, id, 'write')
  const b = await jsonBody(c)
  if (!isHexId(b.folder_id)) throw new ApiError(400)
  const tree = await loadTree(c.env.DB, id)
  await moveEntity(opCtx(c, id), tree, entityId, type, b.folder_id)
  return c.body(null, 204)
})

for (const type of ['doc', 'file', 'folder'] as const) {
  treeApp.delete(`/project/:id{[0-9a-f]+}/${type}/:entityId`, async c => {
    const { id, entityId } = c.req.param()
    if (!isHexId(entityId)) throw new ApiError(404)
    await requireProject(c, id, 'write')
    const tree = await loadTree(c.env.DB, id)
    await deleteEntity(opCtx(c, id), tree, entityId, type, 'editor')
    return c.body(null, 204)
  })
}

// ---------- upload (F6) ----------
treeApp.post('/project/:id{[0-9a-f]+}/upload', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'write')
  const fail = (error: string) => c.json({ success: false, error }, 422)
  const form = await c.req.formData().catch(() => null)
  const file = form?.get('qqfile')
  if (!form || !file || typeof file === 'string') return fail('invalid_filename')
  if (file.size > MAX_UPLOAD_SIZE) return fail('file_too_large')
  const name = String(form.get('name') ?? file.name ?? '')
  if (!name || name.length > 150 || !isCleanFilename(name)) return fail('invalid_filename')
  const tree = await loadTree(c.env.DB, id)
  const ctx = opCtx(c, id)
  let folderId = c.req.query('folder_id') || String(form.get('targetFolderId') ?? '') || tree.root.id
  if (!tree.folder(folderId)) return fail('folder_not_found')
  try {
    const relativePath = form.get('relativePath')
    // Uppy sends the string "null" when the file is not nested in a folder
    if (typeof relativePath === 'string' && relativePath && relativePath !== 'null') {
      const dir = relativePath.split('/').slice(0, -1).join('/')
      if (dir) {
        if (!isCleanPath(dir)) return fail('invalid_filename')
        folderId = await mkdirp(ctx, tree, folderId, dir)
      }
    }
    const existing = tree.childNamed(folderId, name)
    // Binary candidates are hashed and stored as a stream from the parsed form (no extra copy);
    // only possible docs (text names, <= 6 MB) are read into memory to be classified.
    const maybeDoc = (existing?.type === 'doc' || isTextFilename(name)) && file.size <= MAX_TEXT_FILE_SIZE
    let data: Uint8Array | Blob = file
    let kind: UploadType = { binary: true }
    if (maybeDoc) {
      data = new Uint8Array(await file.arrayBuffer())
      kind = classifyUpload(name, data, existing?.type ?? null)
    }
    const entity = await upsertUploaded(ctx, tree, folderId, name, data, kind.binary ? { binary: true } : { binary: false, lines: textToLines(kind.text) })
    return c.json({ success: true, entity_id: entity._id, entity_type: entity.type, hash: entity.hash })
  } catch (e) {
    if (e instanceof ApiError) {
      if (e.body === 'file_already_exists') return fail('duplicate_file_name')
      if (e.body === 'invalid_file_name') return fail('invalid_filename')
      if (typeof e.body === 'string') return fail(e.body)
    }
    throw e
  }
})

// ---------- blobs ----------
type RangeSpec = { offset: number; length?: number } | { suffix: number }
function parseRange(h: string | undefined): RangeSpec | null | 'invalid' {
  if (!h) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim())
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid'
  if (m[1] === '') return { suffix: Number(m[2]) }
  const start = Number(m[1])
  if (m[2] === '') return { offset: start }
  const end = Number(m[2])
  if (end < start) return 'invalid'
  return { offset: start, length: end - start + 1 }
}

/** Serve an R2 blob with ETag/304, Range/206 (HistoryController.requestBlob). */
export async function serveBlob(c: C, hash: string, extraHeaders: Record<string, string> = {}): Promise<Response> {
  const headers = new Headers({
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'private, max-age=86400, stale-while-revalidate=31536000',
    ETag: hash,
    'Accept-Ranges': 'bytes',
    ...extraHeaders,
  })
  const inm = c.req.header('if-none-match')
  if (inm && inm.split(',').some(t => t.trim().replace(/^W\//, '').replace(/"/g, '') === hash)) return new Response(null, { status: 304, headers })
  const isHead = c.req.method === 'HEAD'
  if (hash === EMPTY_BLOB) {
    headers.set('Content-Length', '0')
    return new Response(isHead ? null : '', { status: 200, headers })
  }
  const key = R2Keys.blob(hash)
  if (isHead) {
    const obj = await c.env.BLOBS.head(key)
    if (!obj) return c.body(null, 404)
    headers.set('Content-Length', String(obj.size))
    return new Response(null, { status: 200, headers })
  }
  let range = parseRange(c.req.header('range'))
  if (range === 'invalid') range = null
  if (range) {
    const head = await c.env.BLOBS.head(key)
    if (!head) return c.body(null, 404)
    const size = head.size
    let start: number, end: number
    if ('suffix' in range) {
      start = Math.max(0, size - range.suffix)
      end = size - 1
    } else {
      start = range.offset
      end = range.length == null ? size - 1 : Math.min(size - 1, range.offset + range.length - 1)
    }
    if (start >= size || size === 0) {
      headers.set('Content-Range', `bytes */${size}`)
      return new Response(null, { status: 416, headers })
    }
    const obj = await c.env.BLOBS.get(key, { range: { offset: start, length: end - start + 1 } })
    if (!obj) return c.body(null, 404)
    headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
    headers.set('Content-Length', String(end - start + 1))
    return new Response(obj.body, { status: 206, headers })
  }
  const obj = await c.env.BLOBS.get(key)
  if (!obj) return c.body(null, 404)
  headers.set('Content-Length', String(obj.size))
  return new Response(obj.body, { status: 200, headers })
}

async function projectBlob(c: C) {
  const { id, hash } = c.req.param() as { id: string; hash: string }
  if (!/^[0-9a-f]{40}$/.test(hash)) throw new ApiError(400)
  await requireProject(c, id, 'read')
  if (hash !== EMPTY_BLOB) {
    const ok = await c.env.DB.prepare('SELECT 1 FROM project_blobs WHERE project_id = ? AND hash = ?').bind(id, hash).first()
    if (!ok) {
      const fallback = c.req.query('fallback')
      const viaFile = fallback && isHexId(fallback)
        ? await c.env.DB.prepare("SELECT hash FROM entities WHERE id = ? AND project_id = ? AND type = 'file'").bind(fallback, id).first<{ hash: string }>()
        : null
      if (!viaFile?.hash) return c.body(null, 404)
      return serveBlob(c, viaFile.hash)
    }
  }
  return serveBlob(c, hash)
}
treeApp.get('/project/:id{[0-9a-f]+}/blob/:hash', projectBlob) // Hono also routes HEAD to GET handlers

async function projectFile(c: C) {
  const { id, fileId } = c.req.param() as { id: string; fileId: string }
  await requireProject(c, id, 'read')
  const e = await c.env.DB.prepare("SELECT name, hash FROM entities WHERE id = ? AND project_id = ? AND type = 'file' AND deleted = 0")
    .bind(fileId, id)
    .first<{ name: string; hash: string }>()
  if (!e?.hash) return c.body(null, 404)
  return serveBlob(c, e.hash, {
    'Content-Disposition': `attachment; filename="${encodeURIComponent(e.name)}"`,
    'Cache-Control': 'private, max-age=3600',
  })
}
treeApp.get('/project/:id{[0-9a-f]+}/file/:fileId', projectFile)

/** Signed blob URL for the compile container (lib/sign.ts; path = `/internal/blob/<hash>`). No Access user. */
treeApp.get('/internal/blob/:hash', async c => {
  const hash = c.req.param('hash')
  if (!/^[0-9a-f]{40}$/.test(hash)) return c.body(null, 404)
  const ok = await verifyPath(c.env.SIGNING_KEY, `/internal/blob/${hash}`, c.req.query('exp') ?? null, c.req.query('sig') ?? null)
  if (!ok) return c.body(null, 403)
  return serveBlob(c, hash)
})

// ---------- linked files (P2) ----------
treeApp.post('/project/:id{[0-9a-f]+}/linked_file', c => c.json({ message: 'linked files are not supported' }, 501))
treeApp.post('/project/:id{[0-9a-f]+}/linked_file/:fileId/refresh', c => c.json({ message: 'linked files are not supported' }, 501))
