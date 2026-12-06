/**
 * Entry point of the SELF-HOSTED Cloudleaf server (Docker / any Linux host; workerd with on-disk D1, R2
 * and Durable Objects, assembled by selfhost/scripts/build-kit.mjs). It is the unchanged production
 * Worker plus the adaptations a server without Cloudflare needs:
 *  1. Edge emulation: the request URL is put on PUBLIC_URL (as Cloudflare would present it), client-sent
 *     edge headers (CF-Connecting-IP, ...) are dropped and CF-Connecting-IP is set from the trusted
 *     reverse proxy (TRUST_PROXY=1) or the socket peer: the login rate limits key on it.
 *  2. Compiles: CompilerDO keeps all its logic (CompilerCore: sync state, incremental compiles, R2
 *     persistence of PDFs), but its container is the compose stack's long-running compile service
 *     (COMPILE_URL, shared secret COMPILE_TOKEN). The compile service fetches binary resources from this
 *     server's signed /internal/blob/ URLs on INTERNAL_ORIGIN (no outbound interception here).
 *  3. AI: there is no Workers AI binding; the app resolves AI_PROVIDER / per-user providers itself (worker/src/ai/provider-config.ts).
 *  4. Plain-HTTP LAN installs may opt out of `Secure` cookies (INSECURE_HTTP_COOKIES=1).
 * Scheduled GitHub sync and backups use Durable Object alarms, which workerd persists and fires itself:
 * no cron is needed.
 *
 * NOTE: workerd treats every named export of this module as a handler / Durable Object class: export
 * only those (helpers live in ./lib.ts).
 */
import worker from '../worker/src/index'
import type { Env } from '../worker/src/contracts'
import { CompilerDO as ProductionCompilerDO } from '../worker/src/compiler'
import { CompilerCore } from '../worker/src/compiler/core'
import { ProjectDO as ProductionProjectDO, GitSyncDO as ProductionGitSyncDO, BackupDO as ProductionBackupDO } from '../worker/src/index'
import { cleanEnv, clientIp, gatewayContainer, insecureCookies, toWorkerRequest, withoutSecureCookies, type SelfhostVars } from './lib'
export { CompilerBlobGateway } from '../worker/src/index'

type SelfhostEnv = Env & SelfhostVars

const cleaned = new WeakMap<object, object>()
function clean<E extends object>(env: E): E {
  let c = cleaned.get(env)
  if (!c) cleaned.set(env, (c = cleanEnv(env)))
  return c as E
}

export class ProjectDO extends ProductionProjectDO {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, clean(env))
  }
}
export class GitSyncDO extends ProductionGitSyncDO {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, clean(env))
  }
}
export class BackupDO extends ProductionBackupDO {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, clean(env))
  }
}

export class CompilerDO extends ProductionCompilerDO {
  constructor(ctx: DurableObjectState, rawEnv: SelfhostEnv) {
    const env = clean(rawEnv)
    super(ctx, env)
    if (env.COMPILE_URL) {
      // same CompilerCore, different "container"; no blob gateway (no outbound interception here)
      ;(this as unknown as { core: CompilerCore }).core = new CompilerCore({
        container: gatewayContainer(env.COMPILE_URL, env.COMPILE_TOKEN ?? ''),
        bucket: env.BLOBS,
        storage: ctx.storage,
        idleMs: Number(env.COMPILER_IDLE_MS) || 300_000,
        publicOrigin: env.INTERNAL_ORIGIN || env.APP_ORIGIN,
        waitUntil: p => ctx.waitUntil(p),
        log: (...a) => console.log(...a),
      })
    }
  }
}

async function health(env: SelfhostEnv): Promise<Response> {
  try {
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM d1_migrations').first<{ n: number }>()
    return Response.json({ status: 'ok', migrations: row?.n ?? 0 }, { headers: { 'cache-control': 'no-store' } })
  } catch {
    return Response.json({ status: 'error' }, { status: 503 })
  }
}

export default {
  async fetch(req: Request, rawEnv: SelfhostEnv, ctx: ExecutionContext): Promise<Response> {
    const env = clean(rawEnv)
    const path = new URL(req.url).pathname
    if (path === '/healthz' && req.method === 'GET') return health(env)
    const res = await worker.fetch(toWorkerRequest(req, env.APP_ORIGIN, clientIp(req, env.TRUST_PROXY === '1')), env, ctx)
    return insecureCookies(env) ? withoutSecureCookies(res) : res
  },
} satisfies ExportedHandler<SelfhostEnv>
