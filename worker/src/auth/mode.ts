/** Which login system this instance uses (wrangler var AUTH_MODE). See docs/AUTH.md. */
import type { Env } from '../contracts'

export type AuthMode = 'access' | 'password'

type AuthEnv = Pick<Env, 'AUTH_MODE'>

/** `password` only when explicitly configured; anything else (unset, empty, typo) is Cloudflare Access. */
export function authMode(env: AuthEnv): AuthMode {
  return (env.AUTH_MODE ?? '').trim().toLowerCase() === 'password' ? 'password' : 'access'
}

/** Default public source repository (AGPL-3.0 §13 "Corresponding Source" link); override with SOURCE_URL. */
export const DEFAULT_SOURCE_URL = 'https://github.com/agadin/cloudleaf'

export function sourceUrl(env: Pick<Env, 'SOURCE_URL'>): string {
  const v = (env.SOURCE_URL ?? '').trim()
  return /^https?:\/\//i.test(v) ? v : DEFAULT_SOURCE_URL
}
