/**
 * CompilerDO: single instance (`COMPILER_DO.getByName('compiler')`) owning the compile container
 * through the Durable Object Container API (`this.ctx.container`). All logic lives in CompilerCore.
 */
import { DurableObject } from 'cloudflare:workers'
import type { Env, ObjectId } from '../contracts'
import type { ClsiCompileRequest, FrontendCompileResponse } from './clsi'
import { CompilerCore, ContainerUnavailableError, type CompileOptions, type CompileResult, type ContainerLike, type LastBuild } from './core'

export const COMPILER_DO_NAME = 'compiler'
/** Name of the WorkerEntrypoint (worker/src/compiler/outbound.ts) the main module must export for blob interception. */
export const BLOB_GATEWAY_EXPORT = 'CompilerBlobGateway'

export class CompilerDO extends DurableObject<Env> {
  private core: CompilerCore

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const exportsMap = (ctx.exports ?? {}) as unknown as Record<string, Fetcher | undefined>
    this.core = new CompilerCore({
      container: ctx.container ? (ctx.container as unknown as ContainerLike) : missingContainer(),
      bucket: env.BLOBS,
      storage: ctx.storage,
      idleMs: Number(env.COMPILER_IDLE_MS) || 300_000,
      blobGateway: exportsMap[BLOB_GATEWAY_EXPORT],
      publicOrigin: env.APP_ORIGIN,
      waitUntil: p => ctx.waitUntil(p),
      log: (...a) => console.log(...a),
    })
  }

  compile(projectId: ObjectId, request: ClsiCompileRequest, opts?: CompileOptions): Promise<CompileResult> {
    return this.core.compile(projectId, request, opts)
  }
  stop(projectId: ObjectId): Promise<void> {
    return this.core.stop(projectId)
  }
  clearCache(projectId: ObjectId): Promise<void> {
    return this.core.clearCache(projectId)
  }
  lastBuild(projectId: ObjectId): Promise<LastBuild | undefined> {
    return this.core.lastBuild(projectId)
  }
  cachedBuild(projectId: ObjectId, fingerprint: string): Promise<{ response: FrontendCompileResponse; fresh: boolean } | null> {
    return this.core.cachedBuild(projectId, fingerprint)
  }
  /** Pre-warm (e.g. when a project is opened). Fire-and-forget from callers. */
  async warm(): Promise<void> {
    await this.core.ensureReady()
  }
  status() {
    return this.core.status()
  }

  /**
   * HTTP entry for streaming responses (output files, sync, wordcount). Paths:
   *   GET /output/:projectId/:buildId?file=… → container file (404 if asleep/missing; caller falls back to R2)
   *   GET /sync/:kind/:projectId?...          → clsi sync/code | sync/pdf
   *   POST /wordcount/:projectId              → body: {file, request: ClsiCompileRequest}
   */
  async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request)
    } catch (err) {
      // no container (local dev): answer 503 quietly instead of an uncaught exception per request
      if (err instanceof ContainerUnavailableError) return new Response('compile server unavailable', { status: 503 })
      throw err
    }
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] === 'output' && parts.length >= 3) {
      // file travels as ?file= (preferred) or, legacy, as trailing path segments; either way it is decoded exactly
      // once here, and getOutput re-validates it and re-encodes every segment before it touches the container URL.
      const [, projectId, buildId, ...rest] = parts
      let file: string | null = null
      try {
        file = rest.length ? rest.map(decodeURIComponent).join('/') : url.searchParams.get('file')
      } catch {
        file = null
      }
      const res = file ? await this.core.getOutput(projectId, buildId, file, request.headers) : null
      return res ?? new Response('not found', { status: 404 })
    }
    if (parts[0] === 'sync' && (parts[1] === 'code' || parts[1] === 'pdf') && parts[2]) {
      return this.core.sync(parts[2], parts[1], Object.fromEntries(url.searchParams))
    }
    if (parts[0] === 'wordcount' && parts[1] && request.method === 'POST') {
      const { file, request: req } = (await request.json()) as { file: string; request: ClsiCompileRequest }
      return this.core.wordcount(parts[1], file, async () => req)
    }
    return new Response('not found', { status: 404 })
  }
}

/** Placeholder when the DO runs without a container (e.g. `wrangler dev --enable-containers=false`). */
function missingContainer(): ContainerLike {
  const fail = () => {
    throw new ContainerUnavailableError('no compile container (containers disabled or missing "containers" block in wrangler.jsonc)')
  }
  return {
    running: false,
    start: fail,
    monitor: fail,
    getTcpPort: fail,
    setInactivityTimeout: fail,
  }
}
