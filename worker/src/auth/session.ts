/** Password-mode session lookup shared by authMiddleware (api/auth.ts) and the auth routes. */
import type { Env } from '../contracts'
import { resolveSessionToken, SESSION_COOKIE } from './store'

/** Paths reachable without a session in password mode. */
export function isPublicAuthPath(path: string): boolean {
  return (
    path === '/login' ||
    path === '/setup-admin' ||
    /^\/(invite|reset)\/[A-Za-z0-9_-]{1,100}$/.test(path) ||
    // Project invite page + its account-signup POST: the handler resolves the session
    // itself and shows "log in to accept" (api/routes/sharing.ts). The /accept POST is NOT public.
    /^\/project\/[0-9a-f]{24}\/invite\/token\/[0-9a-f]{1,100}(\/signup)?$/.test(path)
  )
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get('cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    if (part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim())
      } catch {
        return null
      }
    }
  }
  return null
}

/** The session behind the request's `cloudleaf_session` cookie (password mode), or null. */
export async function sessionFromRequest(req: Request, env: Env) {
  const token = readCookie(req, SESSION_COOKIE)
  return token ? resolveSessionToken(env.DB, token) : null
}

