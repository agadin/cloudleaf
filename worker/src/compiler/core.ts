/**
 * CompilerDO logic, kept free of `cloudflare:workers` imports so it can be unit-tested
 * with a mocked container (worker/test/compiler). CompilerDO (index.ts) is a thin wrapper.
 *
 * Container: nginx on :8080 (compiler/rootfs/nginx.conf) in front of clsi + the aux agent.
 */
import { R2Keys, type ObjectId } from '../contracts'
import {
  BLOB_HOST,
  encodePath,
  isSafeOutputPath,
  PERSISTED_OUTPUTS,
  statusForHttp,
  toFrontendResponse,
  toIncremental,
  type ClsiCompileRequest,
  type ClsiCompileResponse,
  type FrontendCompileResponse,
} from './clsi'

export const CONTAINER_PORT = 8080
/** clsi build ids: `<hex time>-<hex random>`. */
export const BUILD_ID = /^[0-9a-f]+-[0-9a-f]+$/
const READY_TIMEOUT_MS = 180_000
const HEALTH_INTERVAL_MS = 300

/** The subset of `ctx.container` we use. */
export interface ContainerLike {
  readonly running: boolean
  start(options?: { enableInternet?: boolean; env?: Record<string, string> }): void
  monitor(): Promise<void>
  getTcpPort(port: number): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> }
  setInactivityTimeout(durationMs: number | bigint): Promise<void>
  signal?(signo: number): void
  interceptOutboundHttp?(addr: string, binding: Fetcher): Promise<void>
}

export interface KVStorage {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
}

export type BucketLike = Pick<R2Bucket, 'get' | 'put' | 'delete' | 'head'>

export interface CoreDeps {
  container: ContainerLike
  bucket: BucketLike
  storage: KVStorage
  idleMs: number
  /** Fetcher that serves `http://${BLOB_HOST}/internal/blob/...` (outbound intercept). Absent → public origin. */
  blobGateway?: Fetcher
  /** Public origin used for blob URLs when no gateway (container then needs internet). */
  publicOrigin: string
  waitUntil(p: Promise<unknown>): void
  sleep?(ms: number): Promise<void>
  log?(...args: unknown[]): void
}

export interface CompileOptions {
  /** Container inactivity timeout to apply (ms); default = deps.idleMs (COMPILER_IDLE_MS). */
  idleMs?: number
  /** compileFingerprint() of the request: stored with a successful build so an unchanged project can
   *  reuse it (cachedBuild) without starting the container. */
  fingerprint?: string
}

export interface LastBuild {
  buildId: string
  /** Files copied to R2 under R2Keys.compileOutput(projectId, buildId, file). */
  files: string[]
  status: string
  at: number
  /** Fingerprint of the sources/options this build was made from (successful builds only). */
  fingerprint?: string
  /** The compile response, limited to the files kept in R2 (replayed by cachedBuild). */
  response?: FrontendCompileResponse
}

export interface CompileResult {
  httpStatus: number
  response: FrontendCompileResponse
  /** Diagnostics for tests/logs. */
  meta: { fresh: boolean; syncType: 'full' | 'incremental'; retried: boolean; auxRestored: number }
}

const lastKey = (projectId: string) => `last:${projectId}`

/** Thrown when the DO has no container at all (e.g. `wrangler dev --enable-containers=false`). */
export class ContainerUnavailableError extends Error {
  override name = 'ContainerUnavailableError'
}

export class CompilerCore {
  private ready: Promise<void> | null = null
  private fresh = false
  /** projectId → syncState successfully synced since the container (re)started. */
  private synced = new Map<string, string>()
  /** Projects whose aux cache was already offered to this container instance. */
  private auxOffered = new Set<string>()
  /** Pending background persistence, so tests (and stop) can await it. */
  pending: Promise<unknown>[] = []

  constructor(private deps: CoreDeps) {}

  private log(...a: unknown[]) {
    this.deps.log?.(...a)
  }

  /** Per isolate, so DO re-instantiation in local dev does not repeat the warning. */
  static warnedNoContainer = false
  /** One concise line per failure (no stack); a missing container is reported once. */
  private logStartFailure(err: unknown) {
    if (err instanceof ContainerUnavailableError) {
      if (CompilerCore.warnedNoContainer) return
      CompilerCore.warnedNoContainer = true
      this.log(`[compiler] ${err.message}; compiles will report "unavailable" (logged once)`)
      return
    }
    this.log(`[compiler] container start failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  private sleep(ms: number) {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise<void>(r => setTimeout(r, ms))
  }

  private background(p: Promise<unknown>) {
    const guarded = p.catch(err => this.log('compiler background task failed', err))
    this.pending.push(guarded)
    this.deps.waitUntil(guarded)
    guarded.finally(() => (this.pending = this.pending.filter(x => x !== guarded)))
  }

  get usesGateway() {
    return !!(this.deps.blobGateway && this.deps.container.interceptOutboundHttp)
  }

  /** Raw fetch to the container (does not start it). */
  containerFetch(path: string, init?: RequestInit): Promise<Response> {
    return this.deps.container.getTcpPort(CONTAINER_PORT).fetch(new Request(`http://container${path}`, init))
  }

  private reset() {
    this.ready = null
    this.synced.clear()
    this.auxOffered.clear()
  }

  /** Starts the container on demand and waits for /health. Returns whether it was (re)started by this call. */
  async ensureReady(): Promise<{ fresh: boolean }> {
    if (this.ready) {
      try {
        await this.ready
        if (this.deps.container.running) return { fresh: false }
      } catch {
        /* fallthrough: retry once */
      }
      this.reset()
    }
    let startedHere = false
    this.ready = (async () => {
      const c = this.deps.container
      if (!c.running) {
        startedHere = true
        this.synced.clear()
        this.auxOffered.clear()
        if (this.usesGateway) await c.interceptOutboundHttp!(BLOB_HOST, this.deps.blobGateway!)
        // No env: with shell-escape, TeX can read the whole environment.
        c.start({ enableInternet: !this.usesGateway })
        c.monitor().then(
          () => this.reset(),
          err => {
            this.log('compile container exited with error', err)
            this.reset()
          }
        )
      }
      await c.setInactivityTimeout(this.deps.idleMs)
      const deadline = Date.now() + READY_TIMEOUT_MS
      for (;;) {
        try {
          const res = await this.containerFetch('/health', { signal: AbortSignal.timeout(2000) })
          if (res.ok) return
          await res.body?.cancel()
        } catch {
          /* not listening yet */
        }
        if (Date.now() > deadline) throw new Error('compile container did not become healthy in time')
        await this.sleep(HEALTH_INTERVAL_MS)
      }
    })()
    try {
      await this.ready
    } catch (err) {
      this.ready = null
      throw err
    }
    this.fresh = startedHere
    return { fresh: startedHere }
  }

  /** Restores the R2 aux snapshot into a fresh compile dir (agent no-ops if the dir is warm). */
  private async restoreAux(projectId: ObjectId, force = false): Promise<number> {
    if (this.auxOffered.has(projectId) && !force) return 0
    this.auxOffered.add(projectId)
    const obj = await this.deps.bucket.get(R2Keys.compileAuxCache(projectId))
    if (!obj) return 0
    const body = await obj.arrayBuffer()
    const res = await this.containerFetch(`/cloudleaf/aux/${encodeURIComponent(projectId)}${force ? '?force=1' : ''}`, { method: 'PUT', body })
    if (!res.ok) {
      this.log('aux restore failed', res.status, await res.text())
      return 0
    }
    const j = (await res.json()) as { restored?: number }
    return j.restored ?? 0
  }

  private rewriteBlobOrigin(req: ClsiCompileRequest): ClsiCompileRequest {
    if (this.usesGateway) return req
    const from = `http://${BLOB_HOST}`
    return {
      compile: {
        ...req.compile,
        resources: req.compile.resources.map(r =>
          r.url?.startsWith(from) ? { ...r, url: this.deps.publicOrigin.replace(/\/$/, '') + r.url.slice(from.length) } : r
        ),
      },
    }
  }

  private async postCompile(projectId: ObjectId, body: ClsiCompileRequest): Promise<{ http: number; json: ClsiCompileResponse | null }> {
    const res = await this.containerFetch(`/project/${encodeURIComponent(projectId)}/compile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    let json: ClsiCompileResponse | null = null
    try {
      json = (await res.json()) as ClsiCompileResponse
    } catch {
      json = null
    }
    return { http: res.status, json }
  }

  /** Compile with `syncType: full` on a fresh container / changed tree, incremental otherwise; 409 → retry full. */
  async compile(projectId: ObjectId, fullRequest: ClsiCompileRequest, opts: CompileOptions = {}): Promise<CompileResult> {
    let fresh: boolean
    // Settings → Compiler → "Container idle timeout" (per user; single compile container)
    const idleChanged = typeof opts.idleMs === 'number' && opts.idleMs > 0 && opts.idleMs !== this.deps.idleMs
    if (idleChanged) this.deps.idleMs = opts.idleMs!
    try {
      ;({ fresh } = await this.ensureReady())
      if (idleChanged && !fresh) await this.deps.container.setInactivityTimeout(this.deps.idleMs).catch(() => {})
    } catch (err) {
      this.logStartFailure(err)
      return {
        httpStatus: 200,
        response: { status: 'unavailable', outputFiles: [], compileGroup: 'standard', outputUrlPrefix: '' },
        meta: { fresh: true, syncType: 'full', retried: false, auxRestored: 0 },
      }
    }
    const full = this.rewriteBlobOrigin(fullRequest)
    const syncState = full.compile.options.syncState
    let auxRestored = 0
    let syncType: 'full' | 'incremental' = 'full'
    if (!this.synced.has(projectId)) {
      try {
        auxRestored = await this.restoreAux(projectId)
      } catch (err) {
        this.log('aux restore error', err)
      }
    } else if (this.synced.get(projectId) === syncState) {
      syncType = 'incremental'
    }
    let retried = false
    let r = await this.postCompile(projectId, syncType === 'full' ? full : toIncremental(full))
    if (r.http === 409 || r.json?.compile?.status === 'conflict') {
      retried = true
      syncType = 'full'
      r = await this.postCompile(projectId, full)
    }
    const clsi: ClsiCompileResponse = r.json?.compile ? r.json : { compile: { status: statusForHttp(r.http) } }
    if (r.http !== 200 && !r.json?.compile?.status) clsi.compile.status = statusForHttp(r.http)
    const response = toFrontendResponse(projectId, clsi)
    if (r.http === 200 || r.http === 500) {
      // clsi resynced the dir (full) or applied the docs (incremental) even if TeX failed.
      this.synced.set(projectId, syncState)
    } else {
      this.synced.delete(projectId)
    }
    if (response.buildId && response.outputFiles.length > 0) this.background(this.persist(projectId, response, opts.fingerprint))
    return { httpStatus: 200, response, meta: { fresh, syncType, retried, auxRestored } }
  }

  /** Copy last PDF/log/synctex to R2 and snapshot aux files, then drop the previous build's copies. */
  async persist(projectId: ObjectId, response: FrontendCompileResponse, fingerprint?: string): Promise<void> {
    const buildId = response.buildId!
    const files: string[] = []
    for (const f of response.outputFiles) {
      if (!PERSISTED_OUTPUTS.test(f.path) || !isSafeOutputPath(f.path)) continue
      const res = await this.containerFetch(`/project/${encodeURIComponent(projectId)}/build/${encodeURIComponent(buildId)}/output/${encodePath(f.path)}`)
      if (!res.ok || !res.body) {
        await res.body?.cancel()
        continue
      }
      await putResponse(this.deps.bucket, R2Keys.compileOutput(projectId, buildId, f.path), res, f.path)
      files.push(f.path)
    }
    const prev = await this.deps.storage.get<LastBuild>(lastKey(projectId))
    const last: LastBuild = { buildId, files, status: response.status, at: Date.now() }
    if (response.status === 'success' && fingerprint && files.includes('output.pdf')) {
      last.fingerprint = fingerprint
      last.response = { ...response, outputFiles: response.outputFiles.filter(f => files.includes(f.path)), outputFilesArchive: null }
    }
    await this.deps.storage.put<LastBuild>(lastKey(projectId), last)
    if (prev && prev.buildId !== buildId) {
      await Promise.all(prev.files.map(f => this.deps.bucket.delete(R2Keys.compileOutput(projectId, prev.buildId, f))))
    }
    if (response.status === 'success') await this.saveAux(projectId)
  }

  async saveAux(projectId: ObjectId): Promise<number> {
    const res = await this.containerFetch(`/cloudleaf/aux/${encodeURIComponent(projectId)}`)
    if (res.status !== 200) {
      await res.body?.cancel()
      return 0
    }
    const buf = await res.arrayBuffer()
    await this.deps.bucket.put(R2Keys.compileAuxCache(projectId), buf, { httpMetadata: { contentType: 'application/x-tar' } })
    return buf.byteLength
  }

  lastBuild(projectId: ObjectId): Promise<LastBuild | undefined> {
    return this.deps.storage.get<LastBuild>(lastKey(projectId))
  }

  /** The last successful build (served from R2, no container), and whether it matches `fingerprint`. */
  async cachedBuild(projectId: ObjectId, fingerprint: string): Promise<{ response: FrontendCompileResponse; fresh: boolean } | null> {
    const last = await this.deps.storage.get<LastBuild>(lastKey(projectId))
    if (!last?.response || last.status !== 'success' || !last.files.includes('output.pdf')) return null
    return { response: last.response, fresh: !!last.fingerprint && last.fingerprint === fingerprint }
  }

  /** Output file from the container if it is running (never starts it). null → caller falls back to R2. */
  async getOutput(projectId: ObjectId, buildId: string, file: string, headers: Headers): Promise<Response | null> {
    if (!this.deps.container.running) return null
    // Defense in depth: callers validate too, but never let a path that could re-decode into `..`/`?`/`#` reach the shared container.
    if (!BUILD_ID.test(buildId) || !isSafeOutputPath(file)) return null
    const fwd = new Headers()
    for (const h of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
      const v = headers.get(h)
      if (v) fwd.set(h, v)
    }
    try {
      const res = await this.containerFetch(`/project/${encodeURIComponent(projectId)}/build/${encodeURIComponent(buildId)}/output/${encodePath(file)}`, { headers: fwd })
      if (res.status === 404) {
        await res.body?.cancel()
        return null
      }
      return res
    } catch {
      return null
    }
  }

  async stop(projectId: ObjectId): Promise<void> {
    if (!this.deps.container.running) return
    const res = await this.containerFetch(`/project/${encodeURIComponent(projectId)}/compile/stop`, { method: 'POST' })
    await res.body?.cancel()
  }

  async clearCache(projectId: ObjectId): Promise<void> {
    this.synced.delete(projectId)
    // "Recompile from scratch": the next compile must really run
    const last = await this.deps.storage.get<LastBuild>(lastKey(projectId))
    if (last?.fingerprint) await this.deps.storage.put<LastBuild>(lastKey(projectId), { ...last, fingerprint: undefined })
    this.auxOffered.add(projectId) // don't resurrect the deleted snapshot on this instance
    await this.deps.bucket.delete(R2Keys.compileAuxCache(projectId))
    if (!this.deps.container.running) return
    const res = await this.containerFetch(`/project/${encodeURIComponent(projectId)}`, { method: 'DELETE' })
    await res.body?.cancel()
  }

  /** SyncTeX. Falls back to the compile dir, then to the R2 aux snapshot (which contains output.synctex.gz). */
  async sync(projectId: ObjectId, kind: 'code' | 'pdf', query: Record<string, string>): Promise<Response> {
    const allowed = kind === 'code' ? ['file', 'line', 'column', 'buildId', 'editorId'] : ['page', 'h', 'v', 'buildId', 'editorId']
    const q = new URLSearchParams()
    for (const k of allowed) if (query[k] != null && query[k] !== '') q.set(k, query[k])
    const call = async (params: URLSearchParams) => {
      const res = await this.containerFetch(`/project/${encodeURIComponent(projectId)}/sync/${kind}?${params}`)
      return res
    }
    const { fresh } = await this.ensureReady()
    if (!fresh) {
      const res = await call(q)
      if (res.status !== 404) return res
      await res.body?.cancel()
    }
    const noBuild = new URLSearchParams(q)
    noBuild.delete('buildId')
    if (!fresh && q.has('buildId')) {
      const res = await call(noBuild)
      if (res.status !== 404) return res
      await res.body?.cancel()
    }
    // compile dir lost (container slept): restore synctex from the aux snapshot
    await this.restoreAux(projectId, !this.synced.has(projectId))
    return call(noBuild)
  }

  /** texcount on the synced compile dir; syncs with the given request first if needed. */
  async wordcount(projectId: ObjectId, file: string, fullRequest: () => Promise<ClsiCompileRequest>): Promise<Response> {
    await this.ensureReady()
    if (!this.synced.has(projectId)) {
      const req = this.rewriteBlobOrigin(await fullRequest())
      const res = await this.containerFetch(`/project/${encodeURIComponent(projectId)}/wordcount?file=${encodeURIComponent(file)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(req),
      })
      if (res.ok) this.synced.set(projectId, req.compile.options.syncState)
      return res
    }
    return this.containerFetch(`/project/${encodeURIComponent(projectId)}/wordcount?file=${encodeURIComponent(file)}`)
  }

  status() {
    return { running: this.deps.container.running, ready: !!this.ready, syncedProjects: [...this.synced.keys()], gateway: this.usesGateway }
  }
}

/** Stream a container response into R2 without buffering large PDFs in DO memory when possible. */
export async function putResponse(bucket: BucketLike, key: string, res: Response, file: string) {
  const len = Number(res.headers.get('content-length'))
  const contentType = res.headers.get('content-type') ?? undefined
  const opts = { httpMetadata: contentType ? { contentType } : undefined, customMetadata: { file } }
  const FLS = (globalThis as { FixedLengthStream?: new (n: number) => TransformStream }).FixedLengthStream
  if (FLS && Number.isFinite(len) && len > 0 && res.body) {
    const { readable, writable } = new FLS(len)
    const piping = res.body.pipeTo(writable)
    await Promise.all([bucket.put(key, readable as ReadableStream, opts), piping])
  } else {
    await bucket.put(key, await res.arrayBuffer(), opts)
  }
}
