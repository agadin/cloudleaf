/**
 * Compile routes (Overleaf web + clsi API shapes): compile, output files (container → R2 fallback, Range),
 * PDF download, compile/stop, clear cache, SyncTeX, word count.
 */
import { Hono } from 'hono'
import type { AppContext, AppEnv, CompileRequestBody, Env, ObjectId, ProjectEntity, SessionUser } from '../contracts'
import { R2Keys } from '../contracts'
import { getProject, permissionsFor, projectStore } from '../api/project-store'
import { projectDO } from '../api/do'
import {
  BLOB_HOST,
  buildClsiRequest,
  compileFingerprint,
  contentTypeFor,
  isCompiler,
  isSafeOutputPath,
  isSafeRelPath,
  resolveRootResourcePath,
  type ClsiCompileRequest,
  type Compiler,
  type FrontendCompileResponse,
} from './clsi'
import type { CompileOptions, CompileResult, LastBuild } from './core'
import { compilePrefsFor, recordCompileUsage } from '../api/routes/cloudleaf-settings'

// ---------- dependencies (overridable in tests) ----------
export interface ProjectInfo {
  id: ObjectId
  name: string
  compiler: string
  rootDocId: ObjectId | null
}
export interface CompilerStub {
  compile(projectId: ObjectId, request: ClsiCompileRequest, opts?: CompileOptions): Promise<CompileResult>
  stop(projectId: ObjectId): Promise<void>
  clearCache(projectId: ObjectId): Promise<void>
  lastBuild(projectId: ObjectId): Promise<LastBuild | undefined>
  cachedBuild(projectId: ObjectId, fingerprint: string): Promise<{ response: FrontendCompileResponse; fresh: boolean } | null>
  fetch(request: Request): Promise<Response>
}
export interface CompileDeps {
  /** null when the project does not exist or the user may not access it. */
  getProject(env: Env, projectId: ObjectId, user: SessionUser | undefined): Promise<ProjectInfo | null>
  listEntities(env: Env, projectId: ObjectId): Promise<ProjectEntity[]>
  getAllDocs(env: Env, projectId: ObjectId): Promise<Record<ObjectId, { lines: string[]; version: number }>>
  compiler(env: Env): CompilerStub
  /** Settings → Compiler (timeout, container idle) for the user; never throws. */
  compilePrefs(env: Env, userId: string | undefined): Promise<{ timeoutS: number; idleMs: number }>
  /** Usage & costs accounting; never throws. */
  recordCompile(env: Env, rec: { userId: string; ms: number; coldStart: boolean; idleMs: number }): Promise<void>
}

const defaultDeps: CompileDeps = {
  async getProject(env, projectId, user) {
    const p = await getProject(env.DB, projectId)
    if (!p) return null
    if (user && !(await permissionsFor(env.DB, p, user.id))) return null
    return { id: p.id, name: p.name, compiler: p.compiler, rootDocId: p.root_doc_id }
  },
  listEntities: (env, projectId) => projectStore(env).listEntities(projectId),
  getAllDocs: async (env, projectId) => (await projectDO(env, projectId)).getAllDocs(),
  compiler: env => env.COMPILER_DO.getByName('compiler') as unknown as CompilerStub,
  compilePrefs: (env, userId) => compilePrefsFor(env, userId),
  recordCompile: (env, rec) => recordCompileUsage(env.DB, rec),
}

let deps: CompileDeps = defaultDeps
/** Test hook: override some dependencies (call with no argument to reset). */
export function setCompileDeps(overrides?: Partial<CompileDeps>) {
  deps = { ...defaultDeps, ...overrides }
}

// ---------- helpers ----------
const OID = /^[0-9a-f]{24}$/
const BUILD = /^[0-9a-f]+-[0-9a-f]+$/

async function loadProject(c: AppContext): Promise<ProjectInfo | Response> {
  const projectId = c.req.param('id')
  if (!projectId || !OID.test(projectId)) return c.text('Not found', 404)
  const project = await deps.getProject(c.env, projectId, c.var.user)
  if (!project) return c.text('Not found', 404)
  return project
}

async function buildRequestFor(
  c: AppContext,
  project: ProjectInfo,
  body: CompileRequestBody & Record<string, unknown>,
  fileLineErrors: boolean
): Promise<{ request: ClsiCompileRequest } | { problem: Record<string, unknown> }> {
  const [entities, docs] = await Promise.all([deps.listEntities(c.env, project.id), deps.getAllDocs(c.env, project.id)])
  const rootDocId = typeof body.rootDoc_id === 'string' && OID.test(body.rootDoc_id) ? body.rootDoc_id : project.rootDocId
  const requested = typeof body.rootResourcePath === 'string' && isSafeRelPath(body.rootResourcePath) ? body.rootResourcePath : null
  const rootResourcePath = resolveRootResourcePath(entities, rootDocId, requested)
  if (!rootResourcePath) return { problem: { mainFile: 'no main file specified' } }
  const compiler: Compiler = isCompiler(body.compiler) ? body.compiler : isCompiler(project.compiler) ? project.compiler : 'pdflatex'
  const request = await buildClsiRequest({
    projectId: project.id,
    entities,
    docs,
    compiler,
    rootResourcePath,
    body,
    fileLineErrors,
    signingKey: c.env.SIGNING_KEY,
    blobOrigin: `http://${BLOB_HOST}`,
  })
  return { request }
}

/** Parses a single `bytes=` range against a known size. null = unsatisfiable, undefined = no/ignored range. */
export function parseRange(header: string | null | undefined, size: number): { offset: number; length: number } | null | undefined {
  if (!header) return undefined
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (m[1] === '' && m[2] === '')) return undefined // multi-range or garbage: send whole file
  let start: number
  let end: number
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (suffix === 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (start >= size || end < start) return null
  return { offset: start, length: end - start + 1 }
}

/** Serve an R2 object with Range/ETag support (pdf.js issues Range requests). */
export async function serveR2(env: Env, key: string, req: Request, file: string, extra: Record<string, string> = {}): Promise<Response> {
  const head = await env.BLOBS.head(key)
  if (!head) return new Response('Not found', { status: 404 })
  const etag = head.httpEtag
  if (req.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: { etag } })
  const headers: Record<string, string> = {
    'content-type': contentTypeFor(file),
    'accept-ranges': 'bytes',
    etag,
    'cache-control': 'private, no-cache',
    ...extra,
  }
  const ifRange = req.headers.get('if-range')
  const range = ifRange && ifRange !== etag ? undefined : parseRange(req.headers.get('range'), head.size)
  if (range === null) {
    return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${head.size}` } })
  }
  if (req.method === 'HEAD') {
    return new Response(null, { status: 200, headers: { ...headers, 'content-length': String(head.size) } })
  }
  const obj = await env.BLOBS.get(key, range ? { range } : undefined)
  if (!obj || !('body' in obj)) return new Response('Not found', { status: 404 })
  if (range) {
    return new Response(obj.body, {
      status: 206,
      headers: {
        ...headers,
        'content-length': String(range.length),
        'content-range': `bytes ${range.offset}-${range.offset + range.length - 1}/${head.size}`,
      },
    })
  }
  return new Response(obj.body, { headers: { ...headers, 'content-length': String(head.size) } })
}

/**
 * The output file path after `/output/`, percent-decoded exactly once from the raw request URL
 * (c.req.path is already partially decoded by Hono, so decoding it again would double-decode `%25`).
 * null if malformed.
 */
export function outputPathFrom(rawUrl: string): string | null {
  const pathname = new URL(rawUrl).pathname
  const i = pathname.indexOf('/output/')
  if (i < 0) return null
  try {
    return pathname
      .slice(i + '/output/'.length)
      .split('/')
      .map(decodeURIComponent)
      .join('/')
  } catch {
    return null
  }
}

const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']

async function serveOutput(c: AppContext, project: ProjectInfo, buildId: string, file: string | null, extra: Record<string, string> = {}) {
  if (file === null || !BUILD.test(buildId) || !isSafeOutputPath(file)) return c.text('Not found', 404)
  const stub = deps.compiler(c.env)
  const fwd = new Headers()
  for (const h of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
    const v = c.req.header(h)
    if (v) fwd.set(h, v)
  }
  const res = await stub.fetch(
    new Request(`http://compiler/output/${encodeURIComponent(project.id)}/${buildId}?${new URLSearchParams({ file })}`, { headers: fwd })
  )
  if (res.status !== 404) {
    const headers = new Headers()
    for (const h of PASS_HEADERS) {
      const v = res.headers.get(h)
      if (v) headers.set(h, v)
    }
    if (file.endsWith('.pdf')) headers.set('content-type', 'application/pdf')
    headers.set('x-accel-buffering', 'no')
    headers.set('cache-control', 'private, no-cache')
    for (const [k, v] of Object.entries(extra)) headers.set(k, v)
    return new Response(res.body, { status: res.status, headers })
  }
  await res.body?.cancel()
  return serveR2(c.env, R2Keys.compileOutput(project.id, buildId, file), c.req.raw, file, extra)
}

const safeName = (name: string) => name.replace(/[^\p{L}\p{Nd}]/gu, '_')
const disposition = (kind: 'inline' | 'attachment', filename: string) =>
  `${kind}; filename="${filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(filename)}`

// ---------- routes ----------
export const compileApp = new Hono<AppEnv>()

compileApp.post('/project/:id/compile', async c => {
  const project = await loadProject(c)
  if (project instanceof Response) return project
  const body = ((await c.req.json().catch(() => ({}))) ?? {}) as CompileRequestBody & Record<string, unknown>
  const fileLineErrors = c.req.query('file_line_errors') !== undefined
  const built = await buildRequestFor(c, project, body, fileLineErrors)
  if ('problem' in built) {
    return c.json({ status: 'validation-problems', validationProblems: built.problem, outputFiles: [], compileGroup: 'standard', outputUrlPrefix: '' })
  }
  const fingerprint = await compileFingerprint(built.request)
  // Automatic compile (on open / after edits) of an unchanged project: replay the last successful build from
  // R2 without starting the container. "Recompile" (manual) always runs TeX.
  if (c.req.query('auto_compile') === 'true') {
    const cached = await deps.compiler(c.env).cachedBuild(project.id, fingerprint).catch(() => null)
    if (cached?.fresh) {
      const { buildId: _b, ...response } = cached.response
      return c.json({ ...response, fromCache: true }, 200)
    }
  }
  const prefs = await deps.compilePrefs(c.env, c.var.user?.id)
  built.request.compile.options.timeout = prefs.timeoutS
  const started = Date.now()
  const result = await deps.compiler(c.env).compile(project.id, built.request, { idleMs: prefs.idleMs, fingerprint })
  if (c.var.user && result.response.status !== 'unavailable') {
    await deps.recordCompile(c.env, { userId: c.var.user.id, ms: Date.now() - started, coldStart: result.meta.fresh, idleMs: prefs.idleMs })
  }
  const { buildId: _buildId, ...response } = result.response
  return c.json(response, 200)
})

// The last successful build, for showing the PDF at once when a project is opened (no container start).
// fresh = the project has not changed since; otherwise the editor shows it while it recompiles.
compileApp.post('/project/:id/compile/last', async c => {
  const project = await loadProject(c)
  if (project instanceof Response) return project
  const body = ((await c.req.json().catch(() => ({}))) ?? {}) as CompileRequestBody & Record<string, unknown>
  const built = await buildRequestFor(c, project, body, c.req.query('file_line_errors') !== undefined)
  if ('problem' in built) return c.json({ status: 'none' })
  let cached: Awaited<ReturnType<CompilerStub['cachedBuild']>> = null
  try {
    cached = await deps.compiler(c.env).cachedBuild(project.id, await compileFingerprint(built.request))
  } catch (err) {
    console.warn('compile/last: cachedBuild failed:', err instanceof Error ? err.message : String(err))
    return c.json({ status: 'none', reason: 'unavailable' })
  }
  if (!cached) return c.json({ status: 'none' })
  const { buildId: _b, ...response } = cached.response
  return c.json({ status: 'ok', fresh: cached.fresh, response: { ...response, fromCache: true } })
})

compileApp.post('/project/:id/compile/stop', async c => {
  const project = await loadProject(c)
  if (project instanceof Response) return project
  await deps.compiler(c.env).stop(project.id)
  return c.body(null, 200)
})

compileApp.delete('/project/:id/output', async c => {
  const project = await loadProject(c)
  if (project instanceof Response) return project
  await deps.compiler(c.env).clearCache(project.id)
  return c.body(null, 204)
})

// Output files: /project/:id[/user/:uid]/build/:buildId/output/<path>
compileApp.on(['GET', 'HEAD'], '/project/:id/build/:buildId/output/*', async c => {
  const project = await loadProject(c)
  if (project instanceof Response) return project
  const file = outputPathFrom(c.req.url)
  return serveOutput(c, project, c.req.param('buildId'), file)
})
compileApp.on(['GET', 'HEAD'], '/project/:id/user/:uid/build/:buildId/output/*', async c => {
  const project = await loadProject(c)
  if (project instanceof Response) return project
  const file = outputPathFrom(c.req.url)
  return serveOutput(c, project, c.req.param('buildId'), file)
})

// "Download PDF": same bytes with Content-Disposition.
compileApp.get('/download/project/:id/build/:buildId/output/output.pdf', async c => {
  const project = await loadProject(c)
  if (project instanceof Response) return project
  const kind = c.req.query('popupDownload') !== undefined ? 'attachment' : 'inline'
  return serveOutput(c, project, c.req.param('buildId'), 'output.pdf', {
    'content-type': 'application/pdf',
    'content-disposition': disposition(kind, `${safeName(project.name)}.pdf`),
  })
})

// Latest PDF of the project (survives container sleep via R2).
compileApp.get('/project/:id/output/output.pdf', async c => {
  const project = await loadProject(c)
  if (project instanceof Response) return project
  const last = await deps.compiler(c.env).lastBuild(project.id)
  if (!last || !last.files.includes('output.pdf')) return c.text('Not found', 404)
  const kind = c.req.query('popupDownload') !== undefined ? 'attachment' : 'inline'
  return serveOutput(c, project, last.buildId, 'output.pdf', {
    'content-type': 'application/pdf',
    'content-disposition': disposition(kind, `${safeName(project.name)}.pdf`),
  })
})

// clsi-cache is a SaaS feature; the frontend only calls this when ol-canUseClsiCache.
compileApp.get('/project/:id/output/cached/output.overleaf.json', c => c.text('Not found', 404))

compileApp.get('/project/:id/sync/:kind{code|pdf}', async c => {
  const project = await loadProject(c)
  if (project instanceof Response) return project
  const kind = c.req.param('kind') as 'code' | 'pdf'
  const q = c.req.query()
  if (kind === 'code') {
    if (!q.file || !isSafeRelPath(q.file.replace(/^\.\//, '').replace(/\/\.\//g, '/')) || !/^\d+$/.test(q.line ?? '') || !/^-?\d+$/.test(q.column ?? '0'))
      return c.text('bad request', 400)
    q.file = q.file.replace(/^\.\//, '').replace(/\/\.\//g, '/')
    q.column ??= '0'
  } else if (!/^\d+$/.test(q.page ?? '') || !Number.isFinite(Number(q.h)) || !Number.isFinite(Number(q.v))) {
    return c.text('bad request', 400)
  }
  if (q.buildId && !BUILD.test(q.buildId)) delete q.buildId
  const params = new URLSearchParams(q)
  const res = await deps.compiler(c.env).fetch(new Request(`http://compiler/sync/${kind}/${project.id}?${params}`))
  if (res.status === 404) return c.text('Not found', 404)
  if (!res.ok) return c.text('sync failed', 500)
  const json = (await res.json()) as Record<string, unknown>
  return c.json({ ...json, downloadedFromCache: false })
})

compileApp.get('/project/:id/wordcount', async c => {
  const project = await loadProject(c)
  if (project instanceof Response) return project
  const built = await buildRequestFor(c, project, {}, false)
  if ('problem' in built) return c.json({ texcount: emptyTexcount('no main file') })
  const requested = c.req.query('rootResourcePath')
  const file = requested && isSafeRelPath(requested) ? requested : built.request.compile.rootResourcePath
  const res = await deps.compiler(c.env).fetch(
    new Request(`http://compiler/wordcount/${project.id}`, { method: 'POST', body: JSON.stringify({ file, request: built.request }) })
  )
  if (!res.ok) return c.json({ texcount: emptyTexcount('word count failed') })
  return c.json(await res.json())
})

const emptyTexcount = (messages: string) => ({
  encode: 'utf8',
  textWords: 0,
  headWords: 0,
  outside: 0,
  headers: 0,
  elements: 0,
  mathInline: 0,
  mathDisplay: 0,
  errors: 1,
  messages,
})
