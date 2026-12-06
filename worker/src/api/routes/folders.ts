/**
 * Dashboard project folders. Per-user nested folders to organise projects
 * on /project; independent of tags and of the in-project file tree.
 *
 *   GET    /api/cloudleaf/folders                 → { folders: Folder[], assignments: { [projectId]: folderId } }
 *   POST   /api/cloudleaf/folders                 { name, parentId? }            → Folder
 *   PATCH  /api/cloudleaf/folders/:id             { name?, parentId? (null=top) } → Folder   (rename / move; POST alias)
 *   DELETE /api/cloudleaf/folders/:id             → 204; subfolders are deleted too, their projects move to
 *                                                   the deleted folder's parent
 *   POST   /api/cloudleaf/folders/move-projects   { projectIds: string[], folderId: string | null } → 204
 */
import { newObjectId } from '../../lib/ids'
import { isHexId, jsonBody, requireProject, router, type C } from '../http'
import { ApiError } from '../ops'

export const foldersApp = router()

export const MAX_FOLDER_NAME = 150
export const MAX_FOLDER_DEPTH = 8

interface FolderRow {
  id: string
  user_id: string
  name: string
  parent_id: string | null
  created: number
}

const view = (f: FolderRow) => ({ id: f.id, name: f.name, parentId: f.parent_id, created: new Date(f.created).toISOString() })

async function userFolders(c: C): Promise<FolderRow[]> {
  const rs = await c.env.DB.prepare('SELECT * FROM project_folders WHERE user_id = ? ORDER BY name COLLATE NOCASE, created')
    .bind(c.var.user.id)
    .all<FolderRow>()
  return rs.results
}

function validName(name: unknown): string {
  if (typeof name !== 'string') throw new ApiError(400, { message: 'name is required' })
  const n = name.trim()
  if (!n) throw new ApiError(400, { message: 'name is required' })
  if (n.length > MAX_FOLDER_NAME) throw new ApiError(400, { message: `name is longer than ${MAX_FOLDER_NAME} characters` })
  if (/[\n\r]/.test(n)) throw new ApiError(400, { message: 'name contains invalid characters' })
  return n
}

function depthOf(byId: Map<string, FolderRow>, id: string | null): number {
  let d = 0
  for (let cur = id ? byId.get(id) : undefined; cur; cur = cur.parent_id ? byId.get(cur.parent_id) : undefined) {
    if (++d > 64) break
  }
  return d
}

function subtreeHeight(all: FolderRow[], id: string): number {
  const kids = all.filter(f => f.parent_id === id)
  return 1 + (kids.length ? Math.max(...kids.map(k => subtreeHeight(all, k.id))) : 0)
}

/** Validates a parent id for the current user (null = top level). */
function checkParent(byId: Map<string, FolderRow>, parentId: unknown): string | null {
  if (parentId === null || parentId === undefined || parentId === '') return null
  if (!isHexId(parentId) || !byId.has(parentId)) throw new ApiError(400, { message: 'parent folder not found' })
  return parentId
}

function assertUniqueName(all: FolderRow[], parentId: string | null, name: string, exceptId?: string) {
  const clash = all.find(f => f.parent_id === parentId && f.id !== exceptId && f.name.toLowerCase() === name.toLowerCase())
  if (clash) throw new ApiError(400, { message: 'a folder with this name already exists here' })
}

foldersApp.get('/api/cloudleaf/folders', async c => {
  const folders = await userFolders(c)
  const rs = await c.env.DB.prepare(
    `SELECT i.project_id, i.folder_id FROM project_folder_items i JOIN projects p ON p.id = i.project_id
     WHERE i.user_id = ? AND p.deleted_at IS NULL`,
  )
    .bind(c.var.user.id)
    .all<{ project_id: string; folder_id: string }>()
  return c.json({
    folders: folders.map(view),
    assignments: Object.fromEntries(rs.results.map(r => [r.project_id, r.folder_id])),
  })
})

foldersApp.post('/api/cloudleaf/folders', async c => {
  const body = await jsonBody<{ name?: unknown; parentId?: unknown }>(c)
  const name = validName(body.name)
  const all = await userFolders(c)
  const byId = new Map(all.map(f => [f.id, f]))
  const parentId = checkParent(byId, body.parentId)
  if (depthOf(byId, parentId) + 1 > MAX_FOLDER_DEPTH) throw new ApiError(400, { message: `folders can be nested at most ${MAX_FOLDER_DEPTH} levels deep` })
  assertUniqueName(all, parentId, name)
  const row: FolderRow = { id: newObjectId(), user_id: c.var.user.id, name, parent_id: parentId, created: Date.now() }
  await c.env.DB.prepare('INSERT INTO project_folders (id, user_id, name, parent_id, created) VALUES (?, ?, ?, ?, ?)')
    .bind(row.id, row.user_id, row.name, row.parent_id, row.created)
    .run()
  return c.json(view(row))
})

async function updateFolder(c: C) {
  const id = c.req.param('id')!
  const body = await jsonBody<{ name?: unknown; parentId?: unknown }>(c)
  const all = await userFolders(c)
  const byId = new Map(all.map(f => [f.id, f]))
  const folder = byId.get(id)
  if (!folder) throw new ApiError(404, { message: 'folder not found' })
  const name = body.name !== undefined ? validName(body.name) : folder.name
  let parentId = folder.parent_id
  if (body.parentId !== undefined) {
    parentId = checkParent(byId, body.parentId)
    // no cycles: the new parent must not be the folder itself or one of its descendants
    for (let cur = parentId ? byId.get(parentId) : undefined; cur; cur = cur.parent_id ? byId.get(cur.parent_id) : undefined) {
      if (cur.id === id) throw new ApiError(400, { message: 'cannot move a folder into itself' })
    }
    if (depthOf(byId, parentId) + subtreeHeight(all, id) > MAX_FOLDER_DEPTH) {
      throw new ApiError(400, { message: `folders can be nested at most ${MAX_FOLDER_DEPTH} levels deep` })
    }
  }
  assertUniqueName(all, parentId, name, id)
  await c.env.DB.prepare('UPDATE project_folders SET name = ?, parent_id = ? WHERE id = ? AND user_id = ?')
    .bind(name, parentId, id, c.var.user.id)
    .run()
  return c.json(view({ ...folder, name, parent_id: parentId }))
}
foldersApp.patch('/api/cloudleaf/folders/:id{[0-9a-f]{24}}', updateFolder)
// POST alias (the frontend fetch helpers have no PATCH)
foldersApp.post('/api/cloudleaf/folders/:id{[0-9a-f]{24}}', updateFolder)

foldersApp.delete('/api/cloudleaf/folders/:id{[0-9a-f]{24}}', async c => {
  const id = c.req.param('id')
  const all = await userFolders(c)
  const folder = all.find(f => f.id === id)
  if (!folder) throw new ApiError(404, { message: 'folder not found' })
  const doomed: string[] = []
  const walk = (fid: string) => {
    doomed.push(fid)
    for (const k of all) if (k.parent_id === fid) walk(k.id)
  }
  walk(id)
  const db = c.env.DB
  const marks = doomed.map(() => '?').join(',')
  const userId = c.var.user.id
  const stmts = [
    folder.parent_id
      ? db.prepare(`UPDATE project_folder_items SET folder_id = ? WHERE user_id = ? AND folder_id IN (${marks})`).bind(folder.parent_id, userId, ...doomed)
      : db.prepare(`DELETE FROM project_folder_items WHERE user_id = ? AND folder_id IN (${marks})`).bind(userId, ...doomed),
    db.prepare(`DELETE FROM project_folders WHERE user_id = ? AND id IN (${marks})`).bind(userId, ...doomed),
  ]
  await db.batch(stmts)
  return c.body(null, 204)
})

foldersApp.post('/api/cloudleaf/folders/move-projects', async c => {
  const body = await jsonBody<{ projectIds?: unknown; folderId?: unknown }>(c)
  const ids = Array.isArray(body.projectIds) ? body.projectIds : []
  if (!ids.length || ids.length > 500 || !ids.every(isHexId)) throw new ApiError(400, { message: 'projectIds must be a non-empty list of project ids' })
  const userId = c.var.user.id
  let folderId: string | null = null
  if (body.folderId !== null && body.folderId !== undefined && body.folderId !== '') {
    if (!isHexId(body.folderId)) throw new ApiError(400, { message: 'folder not found' })
    const f = await c.env.DB.prepare('SELECT id FROM project_folders WHERE id = ? AND user_id = ?').bind(body.folderId, userId).first()
    if (!f) throw new ApiError(400, { message: 'folder not found' })
    folderId = body.folderId
  }
  for (const pid of new Set(ids as string[])) await requireProject(c, pid, 'read')
  const db = c.env.DB
  await db.batch(
    [...new Set(ids as string[])].map(pid =>
      folderId
        ? db
            .prepare(
              'INSERT INTO project_folder_items (user_id, project_id, folder_id) VALUES (?, ?, ?) ON CONFLICT(user_id, project_id) DO UPDATE SET folder_id = excluded.folder_id',
            )
            .bind(userId, pid, folderId)
        : db.prepare('DELETE FROM project_folder_items WHERE user_id = ? AND project_id = ?').bind(userId, pid),
    ),
  )
  return c.body(null, 204)
})
