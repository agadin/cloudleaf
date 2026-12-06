/**
 * History HTTP endpoints (web HistoryRouter.mjs + project-history HttpController + history-v1 project controller),
 * mounted before apiApp in worker/src/index.ts. Shapes follow Overleaf's web history API and project-history service.
 */
import type { Env } from '../contracts'
import { getUsersByIds } from '../api/db'
import { ApiError } from '../api/ops'
import { isHexId, jsonBody, requireProject, router, type C } from '../api/http'
import type { RawChange } from '../project-do/history'
import { getDiff, getFileTreeDiff } from './diff'
import { createLabel, deleteLabel, enrichLabels, getLabels } from './labels'
import { restoreFileFromV2, revertFile, revertProject, zipOfVersion } from './restore'
import { HistoryStore, toRawChunk, type LoadedChunk } from './store'
import { getSummarizedProjectUpdates, updatesResponse } from './summarize'

export const historyApp = router()

const PID = '/project/:id{[0-9a-f]{24}}'

/** Query/body integer like zod `z.coerce.number().int()` (+ optional min 0). */
function intParam(v: unknown, opts: { optional?: boolean; min0?: boolean } = {}): number | undefined {
  if (v == null || v === '') {
    if (opts.optional) return undefined
    throw new ApiError(400, { message: 'invalid version' })
  }
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isInteger(n) || (opts.min0 && n < 0)) throw new ApiError(400, { message: 'invalid version' })
  return n
}
/** JSON body `version`: a JSON number (z.number().int().min(0), no coercion). */
function bodyVersion(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new ApiError(400, { message: 'invalid version' })
  return v
}
function bodyPathname(v: unknown): string {
  if (typeof v !== 'string' || v === '' || v.length > 1024 || v.startsWith('/') || v.split('/').some(p => p === '' || p === '.' || p === '..')) {
    throw new ApiError(400, { message: 'invalid pathname' })
  }
  return v
}

/** HistoryManager.injectUserDetails: meta.users ids → {id, first_name, last_name, email} (unknown → null). */
async function injectUserDetails<T extends { diff?: unknown; updates?: unknown }>(env: Env, data: T): Promise<T> {
  const entries = (Array.isArray(data.diff) ? data.diff : Array.isArray(data.updates) ? data.updates : []) as Array<{ meta?: { users?: unknown[] } }>
  const ids = new Set<string>()
  for (const e of entries) for (const u of e.meta?.users ?? []) if (typeof u === 'string') ids.add(u)
  const users = await getUsersByIds(env.DB, ids)
  const view = new Map([...users].map(([id, u]) => [id, { first_name: u.first_name, last_name: u.last_name, email: u.email, id }]))
  const seen = new Set<unknown>()
  for (const e of entries) {
    if (e.meta == null || seen.has(e.meta)) continue // parts may share one meta object
    seen.add(e.meta)
    e.meta.users = (e.meta.users ?? []).map(u => (typeof u === 'string' || typeof u === 'number' ? view.get(String(u)) ?? null : u))
  }
  return data
}

/**
 * Every blob a served chunk references must pass the /project/:id/blob/:hash ACL (project_blobs). New writes
 * register their blobs; this backfills rows for history recorded before that (and is a cheap no-op otherwise).
 */
async function ensureChunkBlobs(env: Env, projectId: string, chunk: LoadedChunk) {
  const wanted = new Map<string, number>()
  for (const f of Object.values(chunk.snapshot.files)) if (f.hash) wanted.set(f.hash, f.byteLength ?? 0)
  for (const ch of chunk.changes as RawChange[]) {
    for (const op of ch.operations) if ('file' in op && op.file?.hash) wanted.set(op.file.hash, op.file.byteLength ?? 0)
  }
  if (wanted.size === 0) return
  const rs = await env.DB.prepare('SELECT hash FROM project_blobs WHERE project_id = ?').bind(projectId).all<{ hash: string }>()
  for (const r of rs.results) wanted.delete(r.hash)
  if (wanted.size === 0) return
  await env.DB.batch(
    [...wanted].map(([hash, len]) => env.DB.prepare('INSERT OR IGNORE INTO project_blobs (project_id, hash, byte_length) VALUES (?, ?, ?)').bind(projectId, hash, len)),
  )
}

// ---------------------------------------------------------------- project snapshot (ProjectSnapshot in the editor)
/** Changes are written synchronously by ProjectDO, so there is nothing to flush (read-your-writes holds). */
historyApp.post(`${PID}/flush`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  return c.body(null, 204)
})

historyApp.get(`${PID}/latest/history`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const chunk = await new HistoryStore(c.env, id).latestChunk()
  await ensureChunkBlobs(c.env, id, chunk)
  return c.json({ chunk: toRawChunk(chunk) })
})

historyApp.get(`${PID}/changes`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const since = intParam(c.req.query('since'), { optional: true, min0: true }) ?? 0
  const paginated = ['true', '1', 'yes', 'on'].includes((c.req.query('paginated') ?? '').toLowerCase())
  const store = new HistoryStore(c.env, id)
  const n = await store.version()
  if (since > n) return c.json({ error: `Version out of bounds: ${since}` }, 400)
  if (paginated) return c.json(await store.getChangesPage(since))
  const all: RawChange[] = []
  let v = since
  for (;;) {
    const page = await store.getChangesPage(v)
    all.push(...page.changes)
    v += page.changes.length
    if (!page.hasMore || page.changes.length === 0) break
  }
  return c.json(all)
})

// ---------------------------------------------------------------- History panel
historyApp.get(`${PID}/updates`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const before = intParam(c.req.query('before'), { optional: true })
  const minCount = intParam(c.req.query('min_count'), { optional: true })
  const store = new HistoryStore(c.env, id)
  const labels = await getLabels(c.env, id)
  const result = await getSummarizedProjectUpdates(store, labels, { before, min_count: minCount })
  return c.json(await injectUserDetails(c.env, updatesResponse(result)))
})

historyApp.get(`${PID}/diff`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const pathname = c.req.query('pathname')
  if (typeof pathname !== 'string') throw new ApiError(400, { message: 'pathname required' })
  const from = intParam(c.req.query('from'))!
  const to = intParam(c.req.query('to'))!
  const diff = await getDiff(new HistoryStore(c.env, id), pathname, from, to)
  return c.json(await injectUserDetails(c.env, { diff }))
})

historyApp.get(`${PID}/filetree/diff`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  const from = intParam(c.req.query('from'))!
  const to = intParam(c.req.query('to'))!
  return c.json({ diff: await getFileTreeDiff(new HistoryStore(c.env, id), from, to) })
})

// ---------------------------------------------------------------- labels
historyApp.get(`${PID}/labels`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'read')
  return c.json(await enrichLabels(c.env, await getLabels(c.env, id)))
})

historyApp.post(`${PID}/labels`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'review')
  const b = await jsonBody(c)
  if (typeof b.comment !== 'string') throw new ApiError(400, { message: 'invalid comment' })
  const version = bodyVersion(b.version)
  // LabelsManager._validateChunkExistsForVersion
  if (version > (await new HistoryStore(c.env, id).version())) throw new ApiError(404, { message: `version ${version} not found` })
  const label = await createLabel(c.env, id, c.var.user.id, version, b.comment)
  return c.json((await enrichLabels(c.env, [label]))[0])
})

historyApp.delete(`${PID}/labels/:labelId`, async c => {
  const { id, labelId } = c.req.param()
  if (!isHexId(labelId)) throw new ApiError(400)
  const { project } = await requireProject(c, id, 'review')
  await deleteLabel(c.env, id, labelId, project.owner_id === c.var.user.id ? null : c.var.user.id)
  return c.body(null, 204)
})

// ---------------------------------------------------------------- restore / revert / download
historyApp.post(`${PID}/restore_file`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'write')
  const b = await jsonBody(c)
  const entity = await restoreFileFromV2(c.env, new HistoryStore(c.env, id), c.var.user.id, bodyVersion(b.version), bodyPathname(b.pathname))
  return c.json({ type: entity.type, id: entity._id })
})

historyApp.post(`${PID}/revert_file`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'write')
  const b = await jsonBody(c)
  const entity = await revertFile(c.env, new HistoryStore(c.env, id), c.var.user.id, bodyVersion(b.version), bodyPathname(b.pathname))
  return c.json({ type: entity.type, id: entity._id })
})

historyApp.post(`${PID}/revert-project`, async c => {
  const id = c.req.param('id')
  await requireProject(c, id, 'write')
  const b = await jsonBody(c)
  return c.json(await revertProject(c.env, new HistoryStore(c.env, id), c.var.user.id, bodyVersion(b.version)))
})

historyApp.get(`${PID}/version/:version/zip`, async (c: C) => {
  const id = c.req.param('id')!
  const { project } = await requireProject(c, id, 'read')
  const version = intParam(c.req.param('version'), { min0: true })!
  const zip = await zipOfVersion(new HistoryStore(c.env, id), version)
  const name = `${project.name} (Version ${version}).zip`
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return new Response(zip, {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Content-Length': String(zip.byteLength),
    },
  })
})
