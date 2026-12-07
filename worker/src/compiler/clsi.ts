/**
 * Pure helpers shared by the compile routes and CompilerDO: building clsi requests,
 * mapping clsi responses to the shape the Overleaf frontend expects.
 * Mirrors Overleaf's clsi request/response shapes (services/clsi).
 */
import type { CompileRequestBody, ObjectId, ProjectEntity } from '../contracts'
import { signPath } from '../lib/sign'

export const COMPILERS = ['pdflatex', 'latex', 'xelatex', 'lualatex'] as const
export type Compiler = (typeof COMPILERS)[number]
/** Seconds; mirrors api USER_FEATURES.compileTimeout. */
export const COMPILE_TIMEOUT_S = 240
/** Host the container uses for binary resources; intercepted by CompilerDO when possible. */
export const BLOB_HOST = 'blobs.cloudleaf.internal'
/** Lifetime of signed blob URLs handed to clsi. clsi downloads them within the same compile. */
export const BLOB_URL_TTL_S = 15 * 60

export interface ClsiResource {
  path: string
  content?: string
  url?: string
  modified?: number
}

export interface ClsiCompileOptions {
  compiler: Compiler
  timeout: number
  draft: boolean
  stopOnFirstError: boolean
  check?: 'silent' | 'error' | 'validate'
  flags: string[]
  syncType: 'full' | 'incremental'
  syncState: string
  buildId?: string
  editorId?: string
}

export interface ClsiCompileRequest {
  compile: { options: ClsiCompileOptions; rootResourcePath: string; resources: ClsiResource[] }
}

export interface ClsiOutputFile {
  url?: string
  path: string
  type?: string
  build?: string
  size?: number
  contentId?: string
  ranges?: unknown[]
  startXRefTable?: number
}

export interface ClsiCompileResponse {
  compile: {
    status: string
    error?: string | null
    stats?: Record<string, number>
    timings?: Record<string, number>
    buildId?: string
    outputFiles?: ClsiOutputFile[]
    outputUrlPrefix?: string
  }
}

export interface FrontendOutputFile {
  path: string
  url: string
  type?: string
  build?: string
  size?: number
  contentId?: string
  ranges?: unknown[]
  startXRefTable?: number
  createdAt?: string
}

export interface FrontendCompileResponse {
  status: string
  outputFiles: FrontendOutputFile[]
  outputFilesArchive?: { path: 'output.zip'; url: string; type: 'zip' } | null
  compileGroup: string
  clsiServerId?: string
  clsiCacheShard?: string
  validationProblems?: Record<string, unknown>
  stats?: Record<string, number>
  timings?: Record<string, number>
  outputUrlPrefix: string
  pdfDownloadDomain?: string
  pdfCachingMinChunkSize?: number
  buildId?: string
}

export const isCompiler = (s: unknown): s is Compiler => typeof s === 'string' && (COMPILERS as readonly string[]).includes(s)

/** Percent-encodes each `/`-separated segment so the value can never alter URL structure (no `..`, `?`, `#`, `%xx` re-decoding). */
export const encodePath = (s: string) => s.split('/').map(encodeURIComponent).join('/')

export const outputUrl = (projectId: ObjectId, buildId: string, file: string) =>
  `/project/${encodePath(projectId)}/build/${encodePath(buildId)}/output/${encodePath(file)}`

/** Safe relative path for clsi (no leading slash, no .., no empty segments, no backslash/control chars). */
export function isSafeRelPath(p: string): boolean {
  if (!p || p.startsWith('/') || p.includes('\\') || /[\u0000-\u001f\u007f]/.test(p)) return false
  return p.split('/').every(seg => seg !== '' && seg !== '.' && seg !== '..')
}

/**
 * Stricter check for compile *output* file names that end up in URLs: additionally rejects `%`, `?` and `#`
 * so no encoded dot segment / query / fragment can survive a decode on the way to the container.
 * (Project source paths keep the looser isSafeRelPath: they travel in JSON bodies, and Overleaf allows these chars.)
 */
export function isSafeOutputPath(p: string): boolean {
  return isSafeRelPath(p) && !/[%?#]/.test(p)
}

/** Overleaf rule: rootDoc → requested rootResourcePath → main.tex → the only .tex doc. */
export function resolveRootResourcePath(
  entities: ProjectEntity[],
  rootDocId: ObjectId | null | undefined,
  requestedPath?: string | null
): string | null {
  const docs = entities.filter(e => e.type === 'doc')
  const byId = rootDocId ? docs.find(d => d.id === rootDocId) : undefined
  if (byId) return byId.path
  if (requestedPath && docs.some(d => d.path === requestedPath)) return requestedPath
  if (docs.some(d => d.path === 'main.tex')) return 'main.tex'
  const tex = docs.filter(d => /\.(tex|Rtex|ltx)$/i.test(d.name))
  if (tex.length === 1) return tex[0].path
  return null
}

async function sha1Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * ClsiStateManager.computeHash equivalent: changes whenever the set of paths/file hashes
 * or the compile options change (then an incremental sync is not valid any more).
 */
export async function computeSyncState(entities: ProjectEntity[], options: Record<string, unknown>): Promise<string> {
  const parts = entities
    .filter(e => e.type !== 'folder')
    .map(e => (e.type === 'doc' ? `${e.id}:${e.path}` : `${e.id}:${e.hash ?? ''}:${e.path}`))
    .sort()
  const opts = Object.keys(options)
    .sort()
    .map(k => `${k}=${JSON.stringify(options[k])}`)
  return sha1Hex([...parts, ...opts].join('\n'))
}

export interface BuildInput {
  projectId: ObjectId
  entities: ProjectEntity[]
  docs: Record<ObjectId, { lines: string[]; version: number }>
  compiler: Compiler
  rootResourcePath: string
  body: CompileRequestBody & { [k: string]: unknown }
  fileLineErrors: boolean
  signingKey: string
  blobOrigin: string
}

/** Builds a *full* clsi request (all docs inline, binaries as signed hash-in-path URLs). */
export async function buildClsiRequest(input: BuildInput): Promise<ClsiCompileRequest> {
  const resources: ClsiResource[] = []
  for (const e of input.entities) {
    if (!isSafeRelPath(e.path)) continue
    if (e.type === 'doc') {
      const doc = input.docs[e.id]
      if (!doc) continue
      resources.push({ path: e.path, content: doc.lines.join('\n') })
    } else if (e.type === 'file' && e.hash) {
      const signed = await signPath(input.signingKey, `/internal/blob/${e.hash}`, BLOB_URL_TTL_S)
      const modified = Date.parse(e.created)
      resources.push({ path: e.path, url: input.blobOrigin + signed, ...(Number.isFinite(modified) ? { modified } : {}) })
    }
  }
  const b = input.body
  const optionsForHash = {
    compiler: input.compiler,
    draft: !!b.draft,
    stopOnFirstError: !!b.stopOnFirstError,
    check: b.check ?? 'silent',
    fileLineErrors: input.fileLineErrors,
    rootResourcePath: input.rootResourcePath,
  }
  const syncState = await computeSyncState(input.entities, optionsForHash)
  const options: ClsiCompileOptions = {
    compiler: input.compiler,
    timeout: COMPILE_TIMEOUT_S,
    draft: !!b.draft,
    stopOnFirstError: !!b.stopOnFirstError,
    check: b.check === 'error' || b.check === 'validate' ? b.check : 'silent',
    flags: input.fileLineErrors ? ['-file-line-error'] : [],
    syncType: 'full',
    syncState,
  }
  if (typeof b.editorId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(b.editorId)) options.editorId = b.editorId
  return { compile: { options, rootResourcePath: input.rootResourcePath, resources } }
}

/** Incremental variant: same request with only the inline docs (no binaries, no deletions). */
export function toIncremental(req: ClsiCompileRequest): ClsiCompileRequest {
  return {
    compile: {
      ...req.compile,
      options: { ...req.compile.options, syncType: 'incremental' },
      resources: req.compile.resources.filter(r => r.content !== undefined),
    },
  }
}

/** web ClsiManager._parseOutputFiles + CompileController.compile response shape. */
export function toFrontendResponse(projectId: ObjectId, clsi: ClsiCompileResponse, now = new Date()): FrontendCompileResponse {
  const c = clsi.compile
  const outputFiles: FrontendOutputFile[] = (c.outputFiles ?? [])
    .filter(f => f.path && f.build && isSafeOutputPath(f.path))
    .map(f => {
      const out: FrontendOutputFile = { path: f.path, url: outputUrl(projectId, f.build!, f.path), type: f.type, build: f.build }
      if (f.path === 'output.pdf') {
        out.contentId = f.contentId
        out.ranges = f.ranges ?? []
        out.size = f.size
        out.startXRefTable = f.startXRefTable
        out.createdAt = now.toISOString()
      }
      return out
    })
  const buildId = c.buildId ?? outputFiles[0]?.build
  return {
    status: c.status,
    outputFiles,
    outputFilesArchive: buildId ? { path: 'output.zip', url: outputUrl(projectId, buildId, 'output.zip'), type: 'zip' } : null,
    compileGroup: 'standard',
    stats: c.stats,
    timings: c.timings,
    outputUrlPrefix: '',
    buildId,
  }
}

/** Response for non-200 clsi answers (web ClsiManager._postToClsi mapping). */
export function statusForHttp(httpStatus: number): string {
  switch (httpStatus) {
    case 413:
      return 'project-too-large'
    case 409:
      return 'conflict'
    case 423:
      return 'compile-in-progress'
    case 502:
    case 503:
      return 'unavailable'
    case 504:
      return 'timedout'
    default:
      return 'error'
  }
}

/** Output files worth keeping in R2 so the last PDF/log/synctex survive container sleep. */
export const PERSISTED_OUTPUTS = /^(output\.(pdf|log|synctex\.gz|blg)|[^/]+\.blg)$/

export const contentTypeFor = (file: string) =>
  file.endsWith('.pdf')
    ? 'application/pdf'
    : /\.(log|blg|aux|stdout|stderr|txt|tex|bbl|out|toc)$/.test(file)
      ? 'text/plain; charset=utf-8'
      : file.endsWith('.gz')
        ? 'application/gzip'
        : file.endsWith('.zip')
          ? 'application/zip'
          : 'application/octet-stream'

/**
 * Identifies what a compile would produce: every source (doc text, binary file content hash, path) and
 * the options that change the output. Volatile parts (signed blob-URL signatures/expiry, the per-user
 * timeout, incremental/full sync flags) are left out, so the same project content always gives the same
 * fingerprint. Used to reuse the last PDF for an unchanged project without starting the container.
 */
export async function compileFingerprint(req: ClsiCompileRequest): Promise<string> {
  const o = req.compile.options as unknown as Record<string, unknown>
  const opts: Record<string, unknown> = {}
  for (const k of ['compiler', 'draft', 'stopOnFirstError', 'check', 'imageName', 'flags', 'enablePdfCaching']) opts[k] = o[k] ?? null
  const resources = req.compile.resources
    .map(r => [r.path, r.content !== undefined ? `c:${r.content}` : `u:${(r.url ?? '').split('?')[0]}`])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const text = JSON.stringify({ v: 1, root: req.compile.rootResourcePath, opts, resources })
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}
