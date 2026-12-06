/** Dashboard + project-level JSON endpoints (Overleaf web API shapes). */
import { getUsersByIds, iso, type ProjectRow } from '../db'
import { emitToRoom, projectDO } from '../do'
import { isHexId, jsonBody, opCtx, requireProject, router, type C } from '../http'
import { isValidRootDocName, MAX_UPLOAD_SIZE } from '../names'
import { ApiError, validateProjectName } from '../ops'
import { cloneProject, createNewProject, createProjectFromZip, finishImport, safeZipName, StreamingZip, writeProjectZip, type ZipSink } from '../projects-lib'
import { loadTree } from '../project-store'

export const projectsApp = router()

type ListedProject = {
  id: string
  name: string
  owner_id: string
  last_updated: number
  last_updated_by: string | null
  archived: number | null
  trashed: number | null
  access: string
}

/** ProjectListController._getProjects (no pagination, like upstream). */
export async function getProjectsList(c: C, body: { filters?: Record<string, any>; sort?: { by?: string; order?: string } } = {}) {
  const userId = c.var.user.id
  const rs = await c.env.DB.prepare(
    `SELECT p.id, p.name, p.owner_id, p.last_updated, p.last_updated_by, s.archived, s.trashed,
            CASE WHEN p.owner_id = ?1 THEN 'owner' ELSE m.privilege END AS access
     FROM projects p
     LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = ?1 AND m.pending = 0
     LEFT JOIN project_user_state s ON s.project_id = p.id AND s.user_id = ?1
     WHERE p.deleted_at IS NULL AND (p.owner_id = ?1 OR m.user_id IS NOT NULL)`,
  )
    .bind(userId)
    .all<ListedProject>()
  const filters = body.filters ?? {}
  let tagProjectIds: Set<string> | null = null
  if (filters.tag) {
    const tr = await c.env.DB.prepare('SELECT tp.project_id FROM tags t JOIN tag_projects tp ON tp.tag_id = t.id WHERE t.user_id = ? AND t.name = ?')
      .bind(userId, filters.tag)
      .all<{ project_id: string }>()
    tagProjectIds = new Set(tr.results.map(r => r.project_id))
  }
  let projects = rs.results.map(p => {
    const archived = !!p.archived
    return {
      p,
      accessLevel: p.access === 'readAndWrite' && p.owner_id !== userId ? 'readWrite' : p.access,
      archived,
      trashed: !!p.trashed && !archived,
    }
  })
  projects = projects.filter(x => {
    if (filters.ownedByUser && x.accessLevel !== 'owner') return false
    if (filters.sharedWithUser && x.accessLevel === 'owner') return false
    if (filters.archived && !x.archived) return false
    if (filters.trashed && !x.trashed) return false
    if (tagProjectIds && !tagProjectIds.has(x.p.id)) return false
    if (filters.search?.length && !x.p.name.toLowerCase().includes(String(filters.search).toLowerCase())) return false
    return true
  })
  const by = body.sort?.by ?? 'lastUpdated'
  const order = body.sort?.order === 'asc' ? 1 : -1
  const users = await getUsersByIds(c.env.DB, projects.flatMap(x => [x.p.owner_id, x.p.last_updated_by ?? '']))
  const ref = (id: string | null) => {
    const u = id ? users.get(id) : undefined
    return u ? { id: u.id, email: u.email, firstName: u.first_name, lastName: u.last_name } : null
  }
  const key = (x: (typeof projects)[number]) =>
    by === 'title' ? x.p.name.toLowerCase() : by === 'owner' ? (ref(x.p.owner_id)?.email ?? '') : x.p.last_updated
  projects.sort((a, b) => (key(a) < key(b) ? -order : key(a) > key(b) ? order : 0))
  return {
    totalSize: projects.length,
    projects: projects.map(x => ({
      id: x.p.id,
      name: x.p.name,
      owner: ref(x.p.owner_id) ?? undefined,
      lastUpdated: iso(x.p.last_updated),
      lastUpdatedBy: ref(x.p.last_updated_by),
      archived: x.archived,
      trashed: x.trashed,
      accessLevel: x.accessLevel,
      source: x.accessLevel === 'owner' ? 'owner' : 'invite',
    })),
  }
}

projectsApp.post('/api/project', async c => c.json(await getProjectsList(c, await jsonBody(c))))

projectsApp.get('/user/projects', async c => {
  const list = await getProjectsList(c)
  return c.json({
    projects: list.projects.filter(p => !p.archived && !p.trashed).map(p => ({ _id: p.id, name: p.name, accessLevel: p.accessLevel })),
  })
})

const ownerView = (c: C) => ({ _id: c.var.user.id, first_name: c.var.user.firstName, last_name: c.var.user.lastName, email: c.var.user.email })

projectsApp.post('/project/new', async c => {
  const body = await jsonBody(c)
  const name = validateProjectName(body.projectName)
  const template = body.template === 'example' ? 'example' : 'none'
  const projectId = await createNewProject(c.env, c.var.user, name, template)
  return c.json({ project_id: projectId, owner_ref: c.var.user.id, owner: ownerView(c) })
})

projectsApp.post('/project/new/upload', async c => {
  const form = await c.req.formData().catch(() => null)
  const file = form?.get('qqfile')
  if (!file || typeof file === 'string') return c.json({ success: false, error: 'invalid_zip_file' }, 422)
  if (file.size > MAX_UPLOAD_SIZE) return c.json({ success: false, error: 'file_too_large' }, 422)
  const rawName = String(form!.get('name') ?? file.name ?? 'Untitled').split('/').pop()!.replace(/\.zip$/i, '')
  let name: string
  try {
    name = validateProjectName(rawName)
  } catch {
    name = 'Untitled'
  }
  try {
    const projectId = await createProjectFromZip(c.env, c.var.user, name, new Uint8Array(await file.arrayBuffer()))
    return c.json({ success: true, project_id: projectId })
  } catch (e) {
    if (e instanceof ApiError) return c.json(e.body as any, e.status as any)
    throw e
  }
})

// Browser-side zip import (large zips): the client unzips, then
//   1. POST /project/new/import {projectName}  → empty project
//   2. POST /project/:id/upload per entry (relativePath creates folders; MAX_UPLOAD_SIZE per file)
//   3. POST /project/:id/import/finish          → picks the root doc like the server-side import
projectsApp.post('/project/new/import', async c => {
  const body = await jsonBody(c)
  let name: string
  try {
    name = validateProjectName(body.projectName)
  } catch {
    name = 'Untitled'
  }
  const projectId = await createNewProject(c.env, c.var.user, name, 'blank')
  return c.json({ success: true, project_id: projectId })
})

projectsApp.post('/project/:id{[0-9a-f]+}/import/finish', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'owner')
  const rootDocId = await finishImport(c.env, id)
  return c.json({ success: true, project_id: id, rootDocId })
})

projectsApp.post('/project/:id{[0-9a-f]+}/rename', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'owner')
  const name = validateProjectName((await jsonBody(c)).newProjectName)
  await c.env.DB.prepare('UPDATE projects SET name = ? WHERE id = ?').bind(name, id).run()
  await emitToRoom(c.env, id, 'projectNameUpdated', name)
  return c.body(null, 200)
})

async function setUserState(c: C, id: string, field: 'archived' | 'trashed', value: 0 | 1) {
  await requireProject(c, id, 'read')
  const other = field === 'archived' ? 'trashed' : 'archived'
  // archiving un-trashes and trashing un-archives (ProjectHelper / ProjectController)
  const otherVal = value ? 0 : null
  await c.env.DB.prepare(
    `INSERT INTO project_user_state (project_id, user_id, ${field}, ${other}) VALUES (?1, ?2, ?3, COALESCE(?4, 0))
     ON CONFLICT(project_id, user_id) DO UPDATE SET ${field} = ?3, ${other} = COALESCE(?4, ${other})`,
  )
    .bind(id, c.var.user.id, value, otherVal)
    .run()
  return c.body(null, 200)
}
projectsApp.post('/project/:id{[0-9a-f]+}/trash', c => setUserState(c, c.req.param('id'), 'trashed', 1))
projectsApp.delete('/project/:id{[0-9a-f]+}/trash', c => setUserState(c, c.req.param('id'), 'trashed', 0))
projectsApp.post('/project/:id{[0-9a-f]+}/archive', c => setUserState(c, c.req.param('id'), 'archived', 1))
projectsApp.delete('/project/:id{[0-9a-f]+}/archive', c => setUserState(c, c.req.param('id'), 'archived', 0))

projectsApp.delete('/project/:id{[0-9a-f]+}', async c => {
  const id = c.req.param('id')
  if (!isHexId(id)) throw new ApiError(404)
  await requireProject(c, id, 'owner')
  // soft delete (DeletedProject); DO storage + blobs are left for a later GC pass
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE projects SET deleted_at = ? WHERE id = ?').bind(Date.now(), id),
    c.env.DB.prepare('DELETE FROM tag_projects WHERE project_id = ?').bind(id),
    // dashboard folders + master search index
    c.env.DB.prepare('DELETE FROM project_folder_items WHERE project_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM doc_search WHERE project_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM search_index_state WHERE project_id = ?').bind(id),
  ])
  await emitToRoom(c.env, id, 'projectRenamedOrDeletedByExternalSource').catch(() => {})
  return c.body(null, 200)
})

// /project/:id/leave lives in routes/sharing.ts

projectsApp.post('/project/:id{[0-9a-f]+}/clone', async c => {
  const id = c.req.param('id')
  const { project } = await requireProject(c, id, 'read')
  const body = await jsonBody(c)
  const name = validateProjectName(body.projectName ?? `${project.name} (Copy)`)
  const newId = await cloneProject(c.env, c.var.user, id, name)
  const tagIds: string[] = Array.isArray(body.tags) ? body.tags.map((t: any) => t?.id).filter(isHexId) : []
  for (const tagId of tagIds) {
    await c.env.DB.prepare('INSERT OR IGNORE INTO tag_projects (tag_id, project_id) SELECT id, ? FROM tags WHERE id = ? AND user_id = ?')
      .bind(newId, tagId, c.var.user.id)
      .run()
  }
  return c.json({ name, lastUpdated: new Date().toISOString(), project_id: newId, owner_ref: c.var.user.id, owner: ownerView(c) })
})

/** Stream a zip produced by `produce` as the response body (nothing is buffered beyond one chunk). */
function zipResponse(c: C, filename: string, produce: (sink: ZipSink) => Promise<void>): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const writer = writable.getWriter()
  const sink: ZipSink = async (chunk, final) => {
    if (chunk.length) {
      await writer.ready // backpressure: wait for the client to read
      await writer.write(chunk)
    }
    if (final) await writer.close()
  }
  const done = produce(sink).catch(err => {
    console.error('zip download failed', err instanceof Error ? err.message : err)
    return writer.abort(err).catch(() => {})
  })
  try {
    c.executionCtx.waitUntil(done)
  } catch {
    /* no ExecutionContext (tests): the stream consumer drives `done` */
  }
  return new Response(readable, {
    headers: { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${filename}"` },
  })
}

projectsApp.get('/project/:id{[0-9a-f]+}/download/zip', async c => {
  const id = c.req.param('id')
  const { project } = await requireProject(c, id, 'read')
  return zipResponse(c, `${safeZipName(project.name)}.zip`, sink => writeProjectZip(c.env, id, sink))
})

projectsApp.get('/project/download/zip', async c => {
  const ids = (c.req.query('project_ids') ?? '').split(',').filter(isHexId)
  const entries: Array<{ id: string; name: string }> = []
  const used = new Set<string>()
  for (const id of ids) {
    const { project } = await requireProject(c, id, 'read')
    let n = `${safeZipName(project.name)}.zip`
    for (let i = 1; used.has(n); i++) n = `${safeZipName(project.name)} (${i}).zip`
    used.add(n)
    entries.push({ id, name: n })
  }
  const date = new Date().toISOString().slice(0, 10)
  return zipResponse(c, `Cloudleaf Projects (${ids.length} items) ${date}.zip`, async sink => {
    const outer = new StreamingZip(sink)
    for (const e of entries) await writeProjectZip(c.env, e.id, outer.entrySink(e.name))
    await outer.end()
  })
})

// ---------- project settings (E9) ----------
const COMPILERS = ['pdflatex', 'latex', 'xelatex', 'lualatex']

projectsApp.post('/project/:id{[0-9a-f]+}/settings', async c => {
  const id = c.req.param('id')
  const { project } = await requireProject(c, id, 'write')
  const b = await jsonBody(c)
  const db = c.env.DB
  const emits: Array<[string, unknown]> = []
  const set = async (col: keyof ProjectRow, val: unknown, event: string, emitVal: unknown = val) => {
    await db.prepare(`UPDATE projects SET ${col} = ? WHERE id = ?`).bind(val as any, id).run()
    emits.push([event, emitVal])
  }
  if (b.compiler != null) {
    if (!COMPILERS.includes(b.compiler)) throw new ApiError(400, { message: 'invalid compiler' })
    await set('compiler', b.compiler, 'compilerUpdated')
  }
  if (b.imageName != null) await set('image_name', String(b.imageName), 'imageNameUpdated')
  if (b.png2pdf != null) await set('png2pdf', b.png2pdf ? 1 : 0, 'png2pdfUpdated', !!b.png2pdf)
  if (b.name != null) {
    if (project.owner_id !== c.var.user.id) throw new ApiError(403)
    await set('name', validateProjectName(b.name), 'projectNameUpdated')
  }
  if (b.spellCheckLanguage != null) await set('spell_check_language', String(b.spellCheckLanguage), 'spellCheckLanguageUpdated')
  if (b.referenceFormat != null) {
    if (!['bibtex', 'biblatex'].includes(b.referenceFormat)) throw new ApiError(400)
    await set('reference_format', b.referenceFormat, 'referenceFormatUpdated')
  }
  if (b.rootDocId !== undefined || b.mainBibliographyDocId !== undefined) {
    const tree = await loadTree(db, id)
    if (b.rootDocId !== undefined) {
      const doc = tree.get(b.rootDocId)
      if (b.rootDocId && (!doc || doc.type !== 'doc' || !isValidRootDocName(doc.name))) throw new ApiError(400, { message: 'invalid root doc' })
      await set('root_doc_id', b.rootDocId || null, 'rootDocUpdated')
    }
    if (b.mainBibliographyDocId !== undefined) {
      const doc = tree.get(b.mainBibliographyDocId)
      if (b.mainBibliographyDocId && (!doc || doc.type !== 'doc' || !doc.name.endsWith('.bib'))) throw new ApiError(400, { message: 'invalid bibliography doc' })
      await set('main_bibliography_doc_id', b.mainBibliographyDocId || null, 'mainBibliographyDocUpdated')
    }
  }
  if (emits.length) {
    const stub = await projectDO(c.env, id)
    for (const [ev, v] of emits) await stub.emitToRoom(ev, v)
  }
  return c.body(null, 204)
})

projectsApp.post('/project/:id{[0-9a-f]+}/settings/admin', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'owner')
  const level = (await jsonBody(c)).publicAccessLevel
  if (level !== 'private' && level !== 'tokenBased') throw new ApiError(400)
  // link sharing (read/edit token links) is not offered: upstream answers 403 without the link-sharing feature
  if (level === 'tokenBased') throw new ApiError(403, { message: 'link sharing is not available' })
  await c.env.DB.prepare('UPDATE projects SET public_access_level = ? WHERE id = ?').bind(level, id).run()
  await emitToRoom(c.env, id, 'project:publicAccessLevel:changed', { newAccessLevel: level })
  return c.body(null, 204)
})

// ---------- sharing: invites, members, leave, transfer, tokens → routes/sharing.ts ----------

// ---------- entities / doc download / metadata / references ----------
projectsApp.get('/project/:id{[0-9a-f]+}/entities', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const tree = await loadTree(c.env.DB, id)
  const entities = tree
    .all()
    .filter(e => e.type !== 'folder')
    .map(e => ({ path: '/' + tree.path(e.id), type: e.type }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return c.json({ project_id: id, entities })
})

projectsApp.get('/project/:id{[0-9a-f]+}/doc/:docId/download', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const tree = await loadTree(c.env.DB, id)
  const e = tree.get(c.req.param('docId'))
  if (!e || e.type !== 'doc') throw new ApiError(404)
  const doc = await (await projectDO(c.env, id)).getDoc(e.id)
  if (!doc) throw new ApiError(404)
  return new Response(doc.lines.join('\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${encodeURIComponent(e.name)}"` },
  })
})

// MetaHandler (without the 1.6 MB packageMapping: `packages` stays {})
const LABEL_RE = /\\label{(.{0,80}?)}/g
const LABEL_OPTION_RE = /\blabel={?(.{0,80}?)[\s},\]]/g
const PACKAGE_RE = /^\\usepackage(?:\[.{0,80}?])?{(.{0,80}?)}/g
const REQ_PACKAGE_RE = /^\\RequirePackage(?:\[.{0,80}?])?{(.{0,80}?)}/g
const DOCUMENT_CLASS_RE = /^\\documentclass(?:\[.{0,80}?])?{(.{0,80}?)}/
function* lineMatches(re: RegExp, line: string, split = false) {
  re.lastIndex = 0
  let m
  while ((m = re.exec(line))) {
    const v = m[1].trim()
    if (!v) continue
    if (split) yield* v.split(',').map(s => s.trim()).filter(Boolean)
    else yield v
  }
}
export function extractMetaFromDoc(lines: string[]) {
  const meta = { labels: [] as string[], packages: {} as Record<string, unknown>, packageNames: [] as string[], documentClass: null as string | null }
  for (const raw of lines) {
    const line = raw.replace(/(^|[^\\])%.*/, '$1')
    meta.labels.push(...lineMatches(LABEL_RE, line), ...lineMatches(LABEL_OPTION_RE, line))
    meta.packageNames.push(...lineMatches(PACKAGE_RE, line, true), ...lineMatches(REQ_PACKAGE_RE, line, true))
    if (meta.documentClass == null) meta.documentClass = DOCUMENT_CLASS_RE.exec(line)?.[1] ?? null
  }
  return meta
}

projectsApp.get('/project/:id{[0-9a-f]+}/metadata', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const docs = await (await projectDO(c.env, id)).getAllDocs()
  const projectMeta: Record<string, unknown> = {}
  for (const [docId, d] of Object.entries(docs)) projectMeta[docId] = extractMetaFromDoc(d.lines)
  return c.json({ projectId: id, projectMeta })
})

projectsApp.post('/project/:id{[0-9a-f]+}/doc/:docId/metadata', async c => {
  const id = c.req.param('id')
  const docId = c.req.param('docId')
  await requireProject(c, id, 'read')
  const stub = await projectDO(c.env, id)
  const doc = await stub.getDoc(docId)
  if (!doc) throw new ApiError(404)
  const meta = extractMetaFromDoc(doc.lines)
  if ((await jsonBody(c)).broadcast === false) return c.json({ docId, meta })
  await stub.emitToRoom('broadcastDocMeta', { docId, meta })
  return c.body(null, 200)
})

projectsApp.post('/project/:id{[0-9a-f]+}/references/indexAll', async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const b = await jsonBody(c)
  if (b.shouldBroadcast) await emitToRoom(c.env, id, 'references:keys:updated', [], true, b.clientId)
  return c.json({ projectId: id, keys: [] })
})

