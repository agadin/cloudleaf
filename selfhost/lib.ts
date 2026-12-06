/**
 * Helpers of the self-hosted Cloudleaf server (selfhost/entry.ts). Kept in a separate module because
 * workerd treats every named export of the ENTRY module as a handler / Durable Object class: helpers
 * may only be exported from here. No `cloudflare:*` imports, so they are unit-tested in plain Node
 * (selfhost/test/lib.test.ts).
 */
import type { ContainerLike } from '../worker/src/compiler/core'

/** Vars only the self-hosted server reads (set by selfhost/scripts/start.mjs from the container env). */
export interface SelfhostVars {
  /** Base URL of the compile container (clsi + nginx), e.g. http://compiler:8080. */
  COMPILE_URL?: string
  /** Shared secret between this server and the compile container (header x-cloudleaf-compile-token). */
  COMPILE_TOKEN?: string
  /** Origin under which the compile container reaches this server for signed blob URLs, e.g. http://cloudleaf:8080. */
  INTERNAL_ORIGIN?: string
  /** "1": take the client IP from X-Forwarded-For / X-Real-IP set by a reverse proxy in front of the server. */
  TRUST_PROXY?: string
  /** "1" and an http:// PUBLIC_URL: drop `Secure` from cookies (plain-HTTP LAN installs; never on the internet). */
  INSECURE_HTTP_COOKIES?: string
  /** AI provider (see docs/SELF_HOSTING.md). Empty / "none": AI is off unless a user configures a provider in Settings → AI. */
  AI_PROVIDER?: string
}

/** Cloudflare-only or desktop-only values that must never reach the Worker on a self-hosted server. */
const FORCED_UNSET = ['DEV_USER_EMAIL', 'AI_GATEWAY_ID', 'LOCAL_SESSION_TOKEN', 'LOCAL_COMPILE_URL', 'LOCAL_COMPILE_TOKEN', 'CLOUD_AI_PROXY', 'AI_PROXY_SECRET', 'LOCAL_PORT']

/**
 * The prebuilt workerd config carries every per-install value as a fixed-width placeholder that
 * start.mjs replaces with `value + trailing spaces` (the binary config must keep its length). Every
 * string binding is therefore right-trimmed; empty ones are dropped (= unset, as on Cloudflare), and the
 * dev-login / desktop values are always removed (DEV_USER_EMAIL would sign every visitor in as that user).
 */
export function cleanEnv<E extends object>(env: E): E {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(env)) {
    const v = (env as Record<string, unknown>)[k]
    if (FORCED_UNSET.includes(k)) continue
    if (typeof v === 'string') {
      const t = v.trimEnd()
      if (t !== '') out[k] = t
    } else out[k] = v
  }
  return out as E
}

const IP_RE = /^[0-9a-fA-F:.]{2,45}$/

/**
 * Client IP for the Worker's login rate limits (`CF-Connecting-IP` on Cloudflare, which a client cannot
 * forge). Here: the right-most X-Forwarded-For entry (the hop the trusted proxy appended) or X-Real-IP,
 * only with TRUST_PROXY=1; otherwise the socket peer if workerd reports it; otherwise null.
 */
export function clientIp(req: Request, trustProxy: boolean): string | null {
  if (trustProxy) {
    const xff = req.headers.get('x-forwarded-for')
    if (xff) {
      const parts = xff.split(',').map(s => s.trim()).filter(Boolean)
      const last = parts[parts.length - 1]
      if (last && IP_RE.test(last)) return last
    }
    const real = req.headers.get('x-real-ip')?.trim()
    if (real && IP_RE.test(real)) return real
  }
  // workerd reports the socket peer as `cf.clientIp` = "1.2.3.4:5678" / "[::1]:5678"
  const peer = (req as Request & { cf?: { clientIp?: unknown } }).cf?.clientIp
  if (typeof peer !== 'string') return null
  const ip = peer.match(/^\[(.+)\]:\d+$/)?.[1] ?? peer.match(/^([^:]+):\d+$/)?.[1] ?? peer
  return IP_RE.test(ip) ? ip : null
}

/** Headers a client must never be able to set: on Cloudflare the edge sets or strips them. */
const EDGE_HEADERS = ['cf-connecting-ip', 'x-real-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'cf-worker', 'true-client-ip']

/**
 * The request as the Worker sees it on Cloudflare: URL on the public origin (so cookies, redirects,
 * same-origin and websocket-origin checks use PUBLIC_URL, whatever Host/scheme the reverse proxy used),
 * no client-supplied edge headers, and `CF-Connecting-IP` = the client IP (or "unknown").
 */
export function toWorkerRequest(req: Request, publicOrigin: string, ip: string | null): Request {
  const inUrl = new URL(req.url)
  const url = new URL(inUrl.pathname + inUrl.search, publicOrigin)
  const out = new Request(url.toString(), req) // same method, headers, body (streamed), signal
  for (const h of EDGE_HEADERS) out.headers.delete(h)
  out.headers.set('cf-connecting-ip', ip ?? 'unknown')
  return out
}

/** `Secure` dropped from Set-Cookie (only for an explicit plain-HTTP opt-in). Websocket upgrades pass untouched. */
export function withoutSecureCookies(res: Response): Response {
  if (res.status === 101 || !res.headers.has('set-cookie')) return res
  const out = new Response(res.body, res)
  const cookies = res.headers.getSetCookie()
  out.headers.delete('set-cookie')
  for (const c of cookies) out.headers.append('set-cookie', c.replace(/;\s*Secure(?=;|$)/gi, ''))
  return out
}

export function insecureCookies(env: { APP_ORIGIN?: string } & SelfhostVars): boolean {
  return env.INSECURE_HTTP_COOKIES === '1' && (env.APP_ORIGIN ?? '').startsWith('http://')
}

/**
 * `ctx.container` stand-in for CompilerDO: the "container" is the long-running compile service of the
 * compose stack (always on). Every request carries the shared secret; nginx in the compile container
 * rejects requests without it (selfhost/compiler/entrypoint.sh).
 */
export function gatewayContainer(base: string, token: string, fetchImpl: typeof fetch = fetch): ContainerLike {
  const root = base.replace(/\/+$/, '')
  return {
    running: true,
    start() {},
    monitor: () => new Promise<void>(() => {}),
    async setInactivityTimeout() {},
    getTcpPort: () => ({
      fetch(input: RequestInfo | URL, init?: RequestInit) {
        const req = new Request(input, init)
        const u = new URL(req.url)
        const out = new Request(root + u.pathname + u.search, req)
        out.headers.set('x-cloudleaf-compile-token', token)
        return fetchImpl(out)
      },
    }),
  }
}
