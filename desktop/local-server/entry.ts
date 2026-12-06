/**
 * Entry point of the LOCAL Cloudleaf server run by the desktop app (Miniflare/workerd on 127.0.0.1).
 * It is the unchanged production Worker plus three adaptations that only make sense on a laptop:
 *  1. Peer authentication — the local server runs in dev-login mode (no Access: every request is the
 *     owner), so it refuses any Host other than 127.0.0.1/localhost:<port> (DNS rebinding) AND any request
 *     without the app's per-launch secret LOCAL_SESSION_TOKEN (any other local process / user). The app's
 *     webview gets it as an HttpOnly cookie from a one-time bootstrap URL
 *     (/__cl_bootstrap/<token>/<path> → Set-Cookie cl_local, 303 to /<path>); the app's Rust clients send
 *     it as the `x-cloudleaf-local` header. Only the HMAC-signed /internal/blob/ URLs (used by the compile
 *     backends) are exempt — their handler verifies the signature.
 *  2. AI — Workers AI only exists in the cloud: /api/cloudleaf/ai/* for a feature whose provider is
 *     Workers AI (the default) is forwarded to the desktop app's AI proxy (CLOUD_AI_PROXY, loopback),
 *     which adds the user's stored cloud login and calls the cloud. Offline → a clear "AI needs an
 *     internet connection" error. A feature set to an OpenAI-compatible or Anthropic provider in
 *     Settings → AI (e.g. Ollama on localhost) is served by this local Worker, which calls that provider
 *     directly — so local-model autocomplete works offline. Per-user API keys are encrypted with
 *     AI_KEY_SECRET, derived here from the per-install GITHUB_TOKEN_KEY when the app does not set one.
 *  3. Compiles — there is no Cloudflare container on a laptop. CompilerDO keeps all its logic
 *     (CompilerCore: sync state, incremental compiles, R2 persistence of PDFs) but its container is an
 *     adapter that forwards the container's HTTP API (clsi on :8080) to the app's compile runner
 *     (LOCAL_COMPILE_URL, loopback, per-launch token). The runner compiles with the app-managed native
 *     TeX Live 2025 (same trees as the image), the image in Docker, or the cloud (Settings → Compiler). Binary resources are fetched by the compiler from this
 *     server's signed /internal/blob/ URLs (the Docker container reaches them as host.docker.internal).
 */
import worker from '../../worker/src/index'
import type { Env } from '../../worker/src/contracts'
import { csrfTokenFor } from '../../worker/src/api/auth'
import { CompilerDO as ProductionCompilerDO } from '../../worker/src/compiler'
import { CompilerCore, type ContainerLike } from '../../worker/src/compiler/core'
import { ProjectDO as ProductionProjectDO, GitSyncDO as ProductionGitSyncDO, BackupDO as ProductionBackupDO } from '../../worker/src/index'
import { loadUserAiConfig, resolveFeature } from '../../worker/src/ai/provider-config'
import type { AiFeature } from '../../worker/src/ai/providers'
export { CompilerBlobGateway } from '../../worker/src/index'

/**
 * The packaged app (server kit) starts workerd from a prebuilt config in which per-install values were
 * substituted in place, padded with trailing spaces to a fixed width (see desktop/scripts/build-server-kit.mjs).
 * Every string binding is therefore right-trimmed before the Worker or a Durable Object sees it.
 */
function cleanEnv<E extends object>(env: E): E {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(env)) {
    const v = (env as Record<string, unknown>)[k]
    out[k] = typeof v === 'string' ? v.trimEnd() : v
  }
  // per-user AI keys: a stable per-install secret (HKDF in worker/src/ai/key-crypto.ts separates the keys)
  if (!out.AI_KEY_SECRET && typeof out.GITHUB_TOKEN_KEY === 'string' && out.GITHUB_TOKEN_KEY.length >= 16) {
    out.AI_KEY_SECRET = `local-ai-keys:${out.GITHUB_TOKEN_KEY}`
  }
  return out as E
}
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

type LocalEnv = Env & {
  CLOUD_AI_PROXY?: string
  AI_PROXY_SECRET?: string
  LOCAL_PORT?: string
  LOCAL_COMPILE_URL?: string
  LOCAL_COMPILE_TOKEN?: string
  /** Per-launch secret of the desktop app (32 random bytes, hex); required on every request. */
  LOCAL_SESSION_TOKEN?: string
}

// NOTE: workerd treats every named export of this entry module as a handler/Durable Object class, so
// helper constants/functions here must NOT be exported (an exported string broke startup).
const LOCAL_COOKIE = 'cl_local'
const LOCAL_HEADER = 'x-cloudleaf-local'
const BOOTSTRAP_PREFIX = '/__cl_bootstrap/'

/** `ctx.container` stand-in: the "container" is the desktop app's compile gateway (always on; it
 *  starts/stops the real backend itself). */
function gatewayContainer(base: string, token: string): ContainerLike {
  return {
    running: true,
    start() {},
    monitor: () => new Promise<void>(() => {}),
    async setInactivityTimeout() {},
    getTcpPort: () => ({
      fetch(input: RequestInfo | URL, init?: RequestInit) {
        const req = new Request(input, init)
        const u = new URL(req.url)
        const out = new Request(base.replace(/\/$/, '') + u.pathname + u.search, req)
        out.headers.set('x-cloudleaf-compile-token', token) // per-launch secret of the app's runner
        return fetch(out)
      },
    }),
  }
}

export class CompilerDO extends ProductionCompilerDO {
  constructor(ctx: DurableObjectState, rawEnv: LocalEnv) {
    const env = clean(rawEnv)
    super(ctx, env)
    if (env.LOCAL_COMPILE_URL) {
      // same CompilerCore, different "container"; no blob gateway (no outbound interception here)
      ;(this as unknown as { core: CompilerCore }).core = new CompilerCore({
        container: gatewayContainer(env.LOCAL_COMPILE_URL, env.LOCAL_COMPILE_TOKEN ?? ''),
        bucket: env.BLOBS,
        storage: ctx.storage,
        idleMs: Number(env.COMPILER_IDLE_MS) || 300_000,
        publicOrigin: env.APP_ORIGIN,
        waitUntil: p => ctx.waitUntil(p),
        log: (...a) => console.log(...a),
      })
    }
  }
}

function hostAllowed(host: string | null, env: LocalEnv, path: string): boolean {
  if (!host) return false
  const port = env.LOCAL_PORT ?? ''
  const h = host.toLowerCase()
  if ([`127.0.0.1:${port}`, `localhost:${port}`].includes(h)) return true
  // the Docker compile container fetches binaries via signed, expiring blob URLs only
  return h === `host.docker.internal:${port}` && path.startsWith('/internal/blob/')
}

/** Constant-time string equality (length is not secret: the token has a fixed length). */
function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

function cookieValue(req: Request, name: string): string | null {
  const header = req.headers.get('cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim()
  }
  return null
}

/** True when the request carries the app's per-launch secret (header or cookie). Fails closed when the
 *  server was started without one. */
function peerAuthenticated(req: Request, env: LocalEnv): boolean {
  const token = env.LOCAL_SESSION_TOKEN ?? ''
  if (token.length < 32) return false
  const header = req.headers.get(LOCAL_HEADER)
  if (header !== null && safeEqual(header, token)) return true
  const cookie = cookieValue(req, LOCAL_COOKIE)
  return cookie !== null && safeEqual(cookie, token)
}

/** `/__cl_bootstrap/<token>/<rest>?<query>` → sets the HttpOnly session cookie and redirects to `/<rest>?<query>`
 *  (same origin only). Path-based so the start page can append `/project` to the URL it is given. */
function bootstrap(req: Request, env: LocalEnv): Response {
  const url = new URL(req.url)
  const after = url.pathname.slice(BOOTSTRAP_PREFIX.length)
  const slash = after.indexOf('/')
  const given = slash < 0 ? after : after.slice(0, slash)
  const token = env.LOCAL_SESSION_TOKEN ?? ''
  if (req.method !== 'GET' || token.length < 32 || !safeEqual(given, token)) return new Response('Forbidden', { status: 403 })
  const rest = (slash < 0 ? '' : after.slice(slash)).replace(/^[/\\]+/, '')
  let target = new URL('/' + rest + url.search, url.origin)
  if (target.origin !== url.origin) target = new URL('/', url.origin)
  return new Response(null, {
    status: 303,
    headers: {
      location: target.toString(),
      'set-cookie': `${LOCAL_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  })
}

const offline = (message: string, status = 503) =>
  new Response(JSON.stringify({ error: 'ai_unavailable', message }), { status, headers: { 'content-type': 'application/json' } })

/** Provider feature behind an AI route (null = usage: local whenever any feature runs locally). */
function aiFeatureOf(path: string): AiFeature | null {
  const rest = path.slice('/api/cloudleaf/ai/'.length)
  if (rest.startsWith('complete')) return 'complete'
  if (rest.startsWith('chat')) return 'chat' // /chat and /chats…
  if (rest.startsWith('usage')) return null
  return 'commands' // /command, /fix-error
}

/** True when the request's AI feature is configured for a direct (openai/anthropic) or no provider. */
async function aiServedLocally(path: string, env: LocalEnv): Promise<boolean> {
  try {
    const user = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind((env.DEV_USER_EMAIL ?? '').toLowerCase()).first<{ id: string }>()
    if (!user) return false
    const cfg = await loadUserAiConfig(env.DB, user.id)
    const feature = aiFeatureOf(path)
    const features: AiFeature[] = feature ? [feature] : ['complete', 'chat', 'commands']
    return features.some(f => resolveFeature(env, f, cfg).provider !== 'workers-ai')
  } catch {
    return false
  }
}

async function proxyAi(req: Request, env: LocalEnv): Promise<Response> {
  const url = new URL(req.url)
  // same-origin only (the editor page); a CSRF token is required for writes, as on the real server
  const origin = req.headers.get('origin')
  if (origin && origin !== url.origin) return new Response('Forbidden', { status: 403 })
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const user = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind((env.DEV_USER_EMAIL ?? '').toLowerCase()).first<{ id: string }>()
    const expected = user ? await csrfTokenFor(env, user.id) : null
    if (!expected || req.headers.get('x-csrf-token') !== expected) return new Response(JSON.stringify({ message: 'invalid csrf token' }), { status: 403 })
  }
  const headers = new Headers()
  for (const h of ['content-type', 'accept']) {
    const v = req.headers.get(h)
    if (v) headers.set(h, v)
  }
  headers.set('x-cloudleaf-proxy-secret', env.AI_PROXY_SECRET ?? '')
  try {
    return await fetch(`${env.CLOUD_AI_PROXY}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
    })
  } catch {
    return offline('AI needs an internet connection (and the Cloudleaf app running).')
  }
}

export default {
  async fetch(req: Request, rawEnv: LocalEnv, ctx: ExecutionContext): Promise<Response> {
    const env = clean(rawEnv)
    const path = new URL(req.url).pathname
    if (!hostAllowed(req.headers.get('host'), env, path)) return new Response('Forbidden host', { status: 403 })
    if (path.startsWith(BOOTSTRAP_PREFIX)) return bootstrap(req, env)
    // signed, expiring blob URLs (compile backends incl. the Docker container): verified by their handler
    const signedBlob = path.startsWith('/internal/blob/') && (req.method === 'GET' || req.method === 'HEAD')
    if (!signedBlob && !peerAuthenticated(req, env)) return new Response('Forbidden: not the Cloudleaf app', { status: 403 })
    if (path.startsWith('/api/cloudleaf/ai/') && env.CLOUD_AI_PROXY && !(await aiServedLocally(path, env))) return proxyAi(req, env)
    return worker.fetch(req, env, ctx)
  },
} satisfies ExportedHandler<LocalEnv>
