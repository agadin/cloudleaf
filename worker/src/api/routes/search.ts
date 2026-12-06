/**
 * Master search: `GET /api/cloudleaf/search?q=` across every project the user can
 * read — project names, file/doc paths, and doc contents (D1 FTS5 `doc_search`, see ../search-index.ts).
 *
 * Response:
 *   { query,
 *     projects: [{ id, name, lastUpdated, archived, trashed }],
 *     files:    [{ projectId, projectName, id, type: 'doc'|'file', path }],
 *     content:  [{ projectId, projectName, docId, path, total, matches: [{ line, text, ranges }] }],
 *     indexing: number   // projects still waiting for their first full index (results may be incomplete) }
 *
 * The dashboard opens a hit with `/project/:id?doc=<docId>#cl-line=<n>` (Overleaf's `?doc=` deep link +
 * the cloudleaf `deep-link` editor module for the line).
 *
 *   POST /api/cloudleaf/search/reindex   { projectId? } → { indexed: number }  (rebuild one or all projects)
 */
import { loadTree } from '../project-store'
import { isHexId, jsonBody, requireProject, router, type C } from '../http'
import { ftsPhrase, likeEscape, matchLines, reindexProject } from '../search-index'

export const searchApp = router()

export const MAX_QUERY = 200
const MAX_PROJECTS = 10
const MAX_FILES = 25
const MAX_CONTENT_DOCS = 20
/** Projects indexed synchronously per search request (lazy backfill); the rest go to waitUntil. */
const BACKFILL_SYNC = 5

interface Accessible {
  id: string
  name: string
  last_updated: number
  archived: number | null
  trashed: number | null
  indexed_at: number | null
}

async function accessibleProjects(c: C): Promise<Accessible[]> {
  const rs = await c.env.DB.prepare(
    `SELECT p.id, p.name, p.last_updated, s.archived, s.trashed, x.indexed_at
     FROM projects p
     LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = ?1 AND m.pending = 0
     LEFT JOIN project_user_state s ON s.project_id = p.id AND s.user_id = ?1
     LEFT JOIN search_index_state x ON x.project_id = p.id
     WHERE p.deleted_at IS NULL AND (p.owner_id = ?1 OR m.user_id IS NOT NULL)
     ORDER BY p.last_updated DESC`,
  )
    .bind(c.var.user.id)
    .all<Accessible>()
  return rs.results
}

async function backfill(c: C, projects: Accessible[]): Promise<number> {
  const missing = projects.filter(p => p.indexed_at == null)
  const now = missing.slice(0, BACKFILL_SYNC)
  const later = missing.slice(BACKFILL_SYNC)
  for (const p of now) {
    try {
      await reindexProject(c.env, p.id)
    } catch (e) {
      console.warn('search backfill failed', p.id, e)
    }
  }
  if (later.length) {
    const work = (async () => {
      for (const p of later) await reindexProject(c.env, p.id).catch(e => console.warn('search backfill failed', p.id, e))
    })()
    try {
      c.executionCtx.waitUntil(work)
    } catch {
      await work // no execution context (tests)
    }
  }
  return later.length
}

searchApp.get('/api/cloudleaf/search', async c => {
  const query = (c.req.query('q') ?? '').trim().slice(0, MAX_QUERY)
  const empty = { query, projects: [], files: [], content: [], indexing: 0 }
  if (!query) return c.json(empty)
  const projects = await accessibleProjects(c)
  if (!projects.length) return c.json(empty)
  const indexing = await backfill(c, projects)
  const byId = new Map(projects.map(p => [p.id, p]))
  const lower = query.toLowerCase()
  const order = new Map(projects.map((p, i) => [p.id, i]))
  const db = c.env.DB

  // --- project names (prefix matches first, then by last update)
  const projectHits = projects
    .filter(p => p.name.toLowerCase().includes(lower))
    .sort((a, b) => Number(!a.name.toLowerCase().startsWith(lower)) - Number(!b.name.toLowerCase().startsWith(lower)) || order.get(a.id)! - order.get(b.id)!)
    .slice(0, MAX_PROJECTS)
    .map(p => ({ id: p.id, name: p.name, lastUpdated: new Date(p.last_updated).toISOString(), archived: !!p.archived, trashed: !!p.trashed && !p.archived }))

  // --- file / doc names (path match when the query contains a slash). No `IN (ids)` lists: D1 caps bound
  // parameters at 100, so access is re-checked with joins / in JS.
  const leaf = query.includes('/') ? query.split('/').filter(Boolean).pop() ?? query : query
  const fileRows = (
    await db
      .prepare(
        `SELECT e.id, e.project_id, e.type, e.name FROM entities e
         JOIN projects p ON p.id = e.project_id
         LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = ?1 AND m.pending = 0
         WHERE e.deleted = 0 AND e.type IN ('doc', 'file') AND p.deleted_at IS NULL AND (p.owner_id = ?1 OR m.user_id IS NOT NULL)
           AND e.name LIKE ?2 ESCAPE '\\'
         LIMIT 300`,
      )
      .bind(c.var.user.id, `%${likeEscape(leaf)}%`)
      .all<{ id: string; project_id: string; type: 'doc' | 'file'; name: string }>()
  ).results.filter(r => byId.has(r.project_id))

  // --- contents (FTS5 trigram needs >= 3 chars; shorter queries scan with LIKE). Access is scoped in SQL
  // *before* LIMIT: filtering only in JS let other users' matches crowd out the caller's results, which
  // leaked whether a string appears in their private docs. The JS filter stays as a second check.
  const contentAccess = `FROM doc_search
     JOIN projects p ON p.id = doc_search.project_id
     LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = ?2 AND m.pending = 0
     WHERE p.deleted_at IS NULL AND (p.owner_id = ?2 OR m.user_id IS NOT NULL)`
  const contentRows = (
    await (query.length >= 3
      ? db
          .prepare(`SELECT doc_search.project_id, doc_search.doc_id, doc_search.content ${contentAccess} AND doc_search MATCH ?1 LIMIT 300`)
          .bind(ftsPhrase(query), c.var.user.id)
      : db
          .prepare(`SELECT doc_search.project_id, doc_search.doc_id, doc_search.content ${contentAccess} AND doc_search.content LIKE ?1 ESCAPE '\\' LIMIT 300`)
          .bind(`%${likeEscape(query)}%`, c.var.user.id)
    ).all<{ project_id: string; doc_id: string; content: string }>()
  ).results.filter(r => byId.has(r.project_id))

  // resolve paths (and drop deleted docs) from each involved project's tree
  const trees = new Map<string, Awaited<ReturnType<typeof loadTree>>>()
  const treeOf = async (pid: string) => {
    if (!trees.has(pid)) trees.set(pid, await loadTree(db, pid))
    return trees.get(pid)!
  }

  const files: Array<{ projectId: string; projectName: string; id: string; type: 'doc' | 'file'; path: string }> = []
  for (const r of fileRows.sort((a, b) => order.get(a.project_id)! - order.get(b.project_id)!)) {
    if (files.length >= MAX_FILES) break
    const tree = await treeOf(r.project_id).catch(() => null)
    if (!tree || !tree.get(r.id)) continue
    const path = tree.path(r.id)
    if (query.includes('/') && !path.toLowerCase().includes(lower.replace(/^\/+/, ''))) continue
    files.push({ projectId: r.project_id, projectName: byId.get(r.project_id)!.name, id: r.id, type: r.type, path })
  }

  const content: Array<{
    projectId: string
    projectName: string
    docId: string
    path: string
    total: number
    matches: ReturnType<typeof matchLines>['matches']
  }> = []
  for (const r of contentRows.sort((a, b) => order.get(a.project_id)! - order.get(b.project_id)!)) {
    if (content.length >= MAX_CONTENT_DOCS) break
    const tree = await treeOf(r.project_id).catch(() => null)
    const ent = tree?.get(r.doc_id)
    if (!tree || !ent || ent.type !== 'doc') continue
    const { matches, total } = matchLines(r.content, query)
    if (!total) continue
    content.push({ projectId: r.project_id, projectName: byId.get(r.project_id)!.name, docId: r.doc_id, path: tree.path(r.doc_id), total, matches })
  }

  return c.json({ query, projects: projectHits, files, content, indexing })
})

searchApp.post('/api/cloudleaf/search/reindex', async c => {
  const body = await jsonBody<{ projectId?: unknown }>(c)
  if (body.projectId !== undefined) {
    if (!isHexId(body.projectId)) return c.json({ message: 'invalid projectId' }, 400)
    await requireProject(c, body.projectId, 'read')
    await reindexProject(c.env, body.projectId)
    return c.json({ indexed: 1 })
  }
  const projects = await accessibleProjects(c)
  for (const p of projects) await reindexProject(c.env, p.id)
  return c.json({ indexed: projects.length })
})
