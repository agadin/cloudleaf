/**
 * realtimeApp: socket.io 0.9 handshake + websocket upgrade → ProjectDO.
 * `/socket.io/socket.io.js` is NOT served here (frontend ships it as a static asset).
 * xhr-polling is not offered (the frontend is patched to stay on websocket).
 */
import { Hono } from 'hono'
import type { AppContext, AppEnv } from '../contracts'
import { HDR_PROJECT, HDR_USER } from '../contracts'
import { newSid } from './socketio'
import { isObjectId } from './ot'
import { getProjectStore } from './store'

export const realtimeApp = new Hono<AppEnv>()

/** Seconds; client multiplies by 1000. Must be > 0. Server sends `2::` every 25 s. */
export const HEARTBEAT_TIMEOUT_S = 60
export const CLOSE_TIMEOUT_S = 60

const handshake = (c: AppContext) => {
  const user = c.get('user')
  if (!user) return c.text('handshake unauthorized', 403)
  const projectId = c.req.query('projectId')
  if (!isObjectId(projectId)) return c.text('handshake unauthorized', 403)
  c.header('Cache-Control', 'no-store')
  return c.text(`${newSid()}:${HEARTBEAT_TIMEOUT_S}:${CLOSE_TIMEOUT_S}:websocket`)
}

realtimeApp.get('/socket.io/1/', handshake)
realtimeApp.get('/socket.io/1', handshake)

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost']

/** Parse to a normalized origin string (scheme://host[:port]), or null if not a usable http(s) origin. */
const toOrigin = (s: string | undefined | null): string | null => {
  if (!s) return null
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null
  } catch {
    return null
  }
}

/**
 * Origins allowed to open the realtime WebSocket: the request's own origin (same-origin — covers the
 * deployed host, `wrangler dev`, and the desktop app's webview on http://127.0.0.1:<port> or
 * http://localhost:<port>), plus APP_ORIGIN and, when APP_ORIGIN is loopback, its 127.0.0.1/localhost twin.
 */
export function allowedWsOrigins(requestUrl: string, appOrigin: string | undefined): Set<string> {
  const out = new Set<string>()
  const self = toOrigin(requestUrl)
  if (self) out.add(self)
  const app = toOrigin(appOrigin)
  if (app) {
    out.add(app)
    const u = new URL(app)
    if (LOOPBACK_HOSTS.includes(u.hostname)) {
      for (const h of LOOPBACK_HOSTS) {
        u.hostname = h
        out.add(u.origin)
      }
    }
  }
  return out
}

/**
 * Cross-site WebSocket hijacking guard. Browsers always send Origin on a WebSocket handshake and attach
 * cookies (subject to SameSite), so a foreign page must not be able to upgrade. A missing Origin means a
 * non-browser client, which has to present credentials on its own and is allowed.
 */
export function wsOriginAllowed(origin: string | undefined, requestUrl: string, appOrigin: string | undefined): boolean {
  if (origin === undefined) return true
  const o = toOrigin(origin) // "null" (sandboxed iframes, file://) and non-http schemes are rejected
  return o !== null && allowedWsOrigins(requestUrl, appOrigin).has(o)
}

realtimeApp.get('/socket.io/1/websocket/:sid', async c => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') return c.text('expected websocket', 426)
  if (!wsOriginAllowed(c.req.header('Origin'), c.req.url, c.env.APP_ORIGIN)) return c.text('cross-origin websocket forbidden', 403)
  const user = c.get('user')
  if (!user) return c.text('handshake unauthorized', 403)
  const projectId = c.req.query('projectId')
  if (!isObjectId(projectId)) return c.text('missing/bad ?projectId=... query flag on handshake', 400)
  const access = await getProjectStore(c.env).buildJoinProjectJson(projectId, user)
  if (!access) return c.text('handshake unauthorized', 403)

  const headers = new Headers(c.req.raw.headers)
  headers.set(HDR_USER, JSON.stringify({ id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName }))
  headers.set(HDR_PROJECT, projectId)
  const stub = c.env.PROJECT_DO.getByName(projectId)
  return stub.fetch(new Request(c.req.url, { method: 'GET', headers }))
})

// Polling transport is intentionally unsupported.
realtimeApp.all('/socket.io/1/xhr-polling/*', c => c.text('transport not supported', 400))
