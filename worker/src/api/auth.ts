/**
 * Auth middleware: Cloudflare Access JWT (AUTH_MODE=access, default; DEV_USER_EMAIL fallback when ACCESS_AUD
 * is empty) or the built-in password session cookie (AUTH_MODE=password, worker/src/auth), user upsert,
 * CSRF, and case-insensitive path normalisation.
 */
import type { Context, MiddlewareHandler } from 'hono'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import type { AppEnv, Env, SessionUser } from '../contracts'
import { authMode } from '../auth/mode'
import { isPublicAuthPath, sessionFromRequest } from '../auth/session'
import { newObjectId } from '../lib/ids'
import { toSessionUser, type UserRow } from './db'

// ---------- static/exempt paths ----------
const STATIC_PREFIXES = ['/js/', '/stylesheets/', '/fonts/', '/img/', '/images/', '/assets/', '/static/']
const STATIC_FILES = /^\/(favicon[\w-]*\.(svg|ico|png)|apple-touch-icon[\w-]*\.png|web\.sitemanifest\.json|robots\.txt|manifest\.json)$/

export const isStaticPath = (p: string) => STATIC_PREFIXES.some(s => p.startsWith(s)) || STATIC_FILES.test(p)
/** Signed internal URLs (compile container) — verified by their own handlers via lib/sign.ts. */
export const isInternalPath = (p: string) => p.startsWith('/internal/')

// ---------- path normaliser ----------
/** First path segments that Express matched case-insensitively and the frontend may send capitalised (`/Project/...`). */
const CASE_INSENSITIVE_ROOTS = new Set(['project', 'user', 'tag', 'spelling', 'download'])

export function normalisePath(pathname: string): string | null {
  const m = /^\/([^/]+)(.*)$/.exec(pathname)
  if (!m) return null
  const lower = m[1].toLowerCase()
  if (lower !== m[1] && CASE_INSENSITIVE_ROOTS.has(lower)) return `/${lower}${m[2]}`
  return null
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyCtx = any
type Dispatch = (req: Request, env: Env, ctx: AnyCtx) => Promise<Response>
let dispatcher: Dispatch | null = null
/** Test hook / alternative wiring: how a rewritten request is re-dispatched through the root app. */
export function setRootDispatcher(d: Dispatch | null) {
  dispatcher = d
}
async function redispatch(req: Request, env: Env, ctx: AnyCtx): Promise<Response> {
  if (dispatcher) return dispatcher(req, env, ctx)
  const root = (await import('../index')).default as { fetch: (r: Request, e: Env, c?: AnyCtx) => Promise<Response> | Response }
  return root.fetch(req, env, ctx)
}

// ---------- Access JWT ----------
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>()
function jwksFor(teamDomain: string) {
  let jwks = jwksCache.get(teamDomain)
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`))
    jwksCache.set(teamDomain, jwks)
  }
  return jwks
}
/** Test hook: forget cached JWKS (e.g. after rotating the mocked key). */
export const clearJwksCache = () => jwksCache.clear()

function getCookie(req: Request, name: string): string | null {
  const header = req.headers.get('cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return decodeURIComponent(v.join('='))
  }
  return null
}

export class AuthError extends Error {}

/** Returns the authenticated email (lower-cased) or throws AuthError. */
export async function verifyAccess(req: Request, env: Env): Promise<{ email: string; name?: string }> {
  const aud = (env.ACCESS_AUD ?? '').trim()
  if (!aud) {
    const dev = (env.DEV_USER_EMAIL ?? '').trim().toLowerCase()
    if (!dev) throw new AuthError('ACCESS_AUD unset and no DEV_USER_EMAIL configured')
    return { email: dev }
  }
  const team = (env.ACCESS_TEAM_DOMAIN ?? '').trim().replace(/\/+$/, '')
  if (!team) throw new AuthError('ACCESS_TEAM_DOMAIN unset')
  const token = req.headers.get('cf-access-jwt-assertion') ?? getCookie(req, 'CF_Authorization')
  if (!token) throw new AuthError('missing Access token')
  try {
    const { payload } = await jwtVerify(token, jwksFor(team), { issuer: team, audience: aud })
    const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : ''
    if (!email) throw new AuthError('Access token has no email')
    const name = typeof (payload as any).name === 'string' ? ((payload as any).name as string) : undefined
    return { email, name }
  } catch (e) {
    if (e instanceof AuthError) throw e
    throw new AuthError(`invalid Access token: ${(e as Error).message}`)
  }
}

// ---------- user upsert (cached per isolate) ----------
const userCache = new Map<string, { user: SessionUser; at: number }>()
const USER_CACHE_MS = 60_000
export const invalidateUserCache = () => userCache.clear()

export async function upsertUser(db: D1Database, email: string, name?: string): Promise<SessionUser> {
  const hit = userCache.get(email)
  if (hit && Date.now() - hit.at < USER_CACHE_MS) return hit.user
  let row = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<UserRow>()
  const now = Date.now()
  if (!row) {
    const [first, ...rest] = (name ?? '').trim().split(/\s+/).filter(Boolean)
    const firstName = first ?? email.split('@')[0]
    const lastName = rest.join(' ')
    await db
      .prepare(
        `INSERT INTO users (id, email, first_name, last_name, sign_up_date, last_logged_in) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(email) DO NOTHING`,
      )
      .bind(newObjectId(), email, firstName, lastName, now, now)
      .run()
    row = (await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<UserRow>())!
  } else if (!row.last_logged_in || now - row.last_logged_in > 3_600_000) {
    await db.prepare('UPDATE users SET last_logged_in = ? WHERE id = ?').bind(now, row.id).run()
  }
  const user = toSessionUser(row)
  userCache.set(email, { user, at: now })
  return user
}

// ---------- CSRF ----------
async function hmacHex(secret: string, msg: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg))
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** Stable per-user CSRF token (HMAC of the user id with SIGNING_KEY). Put it in `ol-csrfToken`. */
export async function csrfTokenFor(env: Env, userId: string): Promise<string> {
  if (!env.SIGNING_KEY) throw new Error('SIGNING_KEY secret is not configured')
  return (await hmacHex(env.SIGNING_KEY, `csrf:${userId}`)).slice(0, 40)
}
/** Convenience for page renderers: CSRF token for the current user. */
export const getCsrfToken = (c: Context<AppEnv>) => csrfTokenFor(c.env, c.var.user.id)

function timingSafeEqualStr(a: string, b: string) {
  const ab = new TextEncoder().encode(a)
  const bb = new TextEncoder().encode(b)
  return ab.byteLength === bb.byteLength && crypto.subtle.timingSafeEqual(ab, bb)
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

async function csrfOk(c: Context<AppEnv>): Promise<boolean> {
  const expected = await csrfTokenFor(c.env, c.var.user.id)
  let got = c.req.header('x-csrf-token') ?? null
  if (!got) {
    const ct = c.req.header('content-type') ?? ''
    if (ct.startsWith('application/x-www-form-urlencoded') || ct.startsWith('multipart/form-data')) {
      try {
        const form = await c.req.raw.clone().formData()
        const v = form.get('_csrf')
        got = typeof v === 'string' ? v : null
      } catch {
        got = null
      }
    }
  }
  return !!got && timingSafeEqualStr(got, expected)
}

// ---------- middleware ----------
/** Password mode without a valid session: page navigations go to /login, everything else gets 401. */
function notLoggedIn(c: Context<AppEnv>, url: URL): Response {
  const p = url.pathname
  const isPage =
    (c.req.method === 'GET' || c.req.method === 'HEAD') &&
    !p.startsWith('/api/') &&
    !p.startsWith('/socket.io/') &&
    (c.req.header('accept') ?? '').includes('text/html')
  if (isPage) {
    const redir = p === '/' || p === '/project' ? '' : `?redir=${encodeURIComponent(p + url.search)}`
    return c.redirect(`/login${redir}`, 302)
  }
  return c.json({ message: 'not logged in' }, 401)
}

export const authMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const url = new URL(c.req.url)
  const path = url.pathname
  if (isStaticPath(path) || isInternalPath(path)) return next()

  const normalised = normalisePath(path)
  if (normalised && !c.req.header('x-cloudleaf-normalised')) {
    url.pathname = normalised
    const req = new Request(url.toString(), c.req.raw)
    req.headers.set('x-cloudleaf-normalised', '1')
    let ctx: AnyCtx
    try {
      ctx = c.executionCtx
    } catch {
      ctx = undefined
    }
    return redispatch(req, c.env, ctx)
  }

  if (authMode(c.env) === 'password') {
    // built-in login: pre-login pages are public (their POSTs carry a same-origin check, see auth/routes.ts)
    if (isPublicAuthPath(path)) return next()
    const session = await sessionFromRequest(c.req.raw, c.env)
    if (!session) return notLoggedIn(c, url)
    c.set('user', session.user)
  } else {
    let identity: { email: string; name?: string }
    try {
      identity = await verifyAccess(c.req.raw, c.env)
    } catch (e) {
      console.warn('auth failed', (e as Error).message)
      return c.text('Forbidden', 403)
    }
    c.set('user', await upsertUser(c.env.DB, identity.email, identity.name))
  }

  if (!SAFE_METHODS.has(c.req.method) && !path.startsWith('/socket.io/')) {
    if (!(await csrfOk(c))) return c.json({ message: 'invalid csrf token' }, 403)
  }
  return next()
}
