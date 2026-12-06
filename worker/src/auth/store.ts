/** D1 access for password mode: credentials, sessions, invite/reset tokens, rate limits (migration 1000). */
import type { SessionUser } from '../contracts'
import { toSessionUser, type UserRow } from '../api/db'
import { newObjectId } from '../lib/ids'
import { randomToken, sha256Hex } from './crypto'

export const SESSION_COOKIE = 'cloudleaf_session'
export const SESSION_MAX_AGE_MS = 30 * 24 * 3600_000 // absolute lifetime
export const SESSION_IDLE_MS = 14 * 24 * 3600_000 // expires after 14 days without a request
const SESSION_TOUCH_MS = 3600_000 // last_seen_at is written at most hourly
export const INVITE_TTL_MS = 7 * 24 * 3600_000
export const RESET_TTL_MS = 24 * 3600_000

export const normEmail = (e: string) => e.trim().toLowerCase()
export const validEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254

// ---------- users + credentials ----------
export async function findUserByEmail(db: D1Database, email: string): Promise<UserRow | null> {
  return db.prepare('SELECT * FROM users WHERE email = ?').bind(normEmail(email)).first<UserRow>()
}

export interface CredentialRow {
  user_id: string
  password_hash: string
  is_admin: number
  created_at: number
  updated_at: number
}
export const getCredential = (db: D1Database, userId: string) =>
  db.prepare('SELECT * FROM auth_credentials WHERE user_id = ?').bind(userId).first<CredentialRow>()

/** True once /setup-admin has created an administrator. */
export async function hasAdmin(db: D1Database): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 AS x FROM auth_credentials WHERE is_admin = 1 LIMIT 1').first())
}

/** Creates the user row if missing (keeps an existing one, e.g. from Access mode); returns it. */
export async function ensureUser(db: D1Database, email: string, firstName: string, lastName: string, isAdmin: boolean): Promise<UserRow> {
  const e = normEmail(email)
  const now = Date.now()
  await db
    .prepare(
      `INSERT INTO users (id, email, first_name, last_name, is_admin, sign_up_date, last_logged_in) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(email) DO NOTHING`,
    )
    .bind(newObjectId(), e, firstName || e.split('@')[0], lastName, isAdmin ? 1 : 0, now, now)
    .run()
  return (await findUserByEmail(db, e))!
}

export async function setPassword(db: D1Database, userId: string, hash: string, isAdmin?: boolean): Promise<void> {
  const now = Date.now()
  await db
    .prepare(
      `INSERT INTO auth_credentials (user_id, password_hash, is_admin, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)
       ON CONFLICT(user_id) DO UPDATE SET password_hash = ?2, updated_at = ?4, is_admin = COALESCE(?5, is_admin)`,
    )
    .bind(userId, hash, isAdmin ? 1 : 0, now, isAdmin === undefined ? null : isAdmin ? 1 : 0)
    .run()
}

/** Removes a user's ability to log in (projects and data stay). */
export async function revokeUser(db: D1Database, userId: string): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM auth_credentials WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').bind(userId),
    db.prepare("DELETE FROM auth_tokens WHERE user_id = ? AND used_at IS NULL").bind(userId),
  ])
}

// ---------- sessions ----------
export async function createSession(db: D1Database, userId: string, req: Request): Promise<string> {
  const token = randomToken(32)
  const now = Date.now()
  await db
    .prepare('INSERT INTO auth_sessions (id, user_id, created_at, last_seen_at, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(await sha256Hex(token), userId, now, now, now + SESSION_MAX_AGE_MS, (req.headers.get('user-agent') ?? '').slice(0, 300), clientIp(req))
    .run()
  // opportunistic cleanup of expired rows
  await db.prepare('DELETE FROM auth_sessions WHERE expires_at < ?1 OR last_seen_at < ?2').bind(now, now - SESSION_IDLE_MS).run()
  await db.prepare('UPDATE users SET last_logged_in = ? WHERE id = ?').bind(now, userId).run()
  return token
}

export interface ResolvedSession {
  sessionId: string
  user: SessionUser
  isAdmin: boolean
}

/** Looks up a session cookie value; null if unknown, expired, idle too long, or the user lost their credential. */
export async function resolveSessionToken(db: D1Database, token: string): Promise<ResolvedSession | null> {
  if (!token || token.length > 100) return null
  const id = await sha256Hex(token)
  const row = await db
    .prepare(
      `SELECT s.id AS session_id, s.expires_at, s.last_seen_at, c.is_admin AS cred_admin, u.*
         FROM auth_sessions s
         JOIN users u ON u.id = s.user_id
         JOIN auth_credentials c ON c.user_id = s.user_id
        WHERE s.id = ?`,
    )
    .bind(id)
    .first<UserRow & { session_id: string; expires_at: number; last_seen_at: number; cred_admin: number }>()
  if (!row) return null
  const now = Date.now()
  if (row.expires_at <= now || row.last_seen_at + SESSION_IDLE_MS <= now) {
    await db.prepare('DELETE FROM auth_sessions WHERE id = ?').bind(id).run()
    return null
  }
  if (now - row.last_seen_at > SESSION_TOUCH_MS) {
    await db.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE id = ?').bind(now, id).run()
  }
  return { sessionId: id, user: toSessionUser(row), isAdmin: row.cred_admin === 1 }
}

export async function deleteSessionToken(db: D1Database, token: string): Promise<void> {
  if (!token) return
  await db.prepare('DELETE FROM auth_sessions WHERE id = ?').bind(await sha256Hex(token)).run()
}

export async function deleteUserSessions(db: D1Database, userId: string, exceptSessionId?: string): Promise<void> {
  await db.prepare('DELETE FROM auth_sessions WHERE user_id = ? AND id != ?').bind(userId, exceptSessionId ?? '').run()
}

// ---------- invite / reset tokens ----------
export type TokenKind = 'invite' | 'reset'
export interface TokenRow {
  id: string
  kind: TokenKind
  email: string
  user_id: string | null
  created_by: string
  created_at: number
  expires_at: number
  used_at: number | null
}

export async function createLinkToken(db: D1Database, kind: TokenKind, email: string, userId: string | null, createdBy: string): Promise<string> {
  const token = randomToken(32)
  const now = Date.now()
  const ttl = kind === 'invite' ? INVITE_TTL_MS : RESET_TTL_MS
  // a new link replaces older unused ones for the same address
  await db.prepare('DELETE FROM auth_tokens WHERE kind = ? AND email = ? AND used_at IS NULL').bind(kind, normEmail(email)).run()
  await db
    .prepare('INSERT INTO auth_tokens (id, kind, email, user_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(await sha256Hex(token), kind, normEmail(email), userId, createdBy, now, now + ttl)
    .run()
  return token
}

/** A valid (unused, unexpired) token of `kind`, or null. */
export async function findLinkToken(db: D1Database, kind: TokenKind, token: string): Promise<TokenRow | null> {
  if (!token || token.length > 100) return null
  const row = await db.prepare('SELECT * FROM auth_tokens WHERE id = ? AND kind = ?').bind(await sha256Hex(token), kind).first<TokenRow>()
  if (!row || row.used_at != null || row.expires_at <= Date.now()) return null
  return row
}

/** Marks the token used; false if someone else used it first (single use under concurrency). */
export async function consumeLinkToken(db: D1Database, id: string): Promise<boolean> {
  const r = await db.prepare('UPDATE auth_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?').bind(Date.now(), id, Date.now()).run()
  return (r.meta.changes ?? 0) === 1
}

export async function pendingInvites(db: D1Database): Promise<TokenRow[]> {
  const rs = await db.prepare("SELECT * FROM auth_tokens WHERE kind = 'invite' AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC").bind(Date.now()).all<TokenRow>()
  return rs.results
}

export async function deleteInvite(db: D1Database, email: string): Promise<void> {
  await db.prepare("DELETE FROM auth_tokens WHERE kind = 'invite' AND email = ? AND used_at IS NULL").bind(normEmail(email)).run()
}

// ---------- rate limiting ----------
export interface Limit {
  scope: string
  max: number // failures allowed inside the window
  windowMs: number
  lockMs: number
}
export const LOGIN_PER_ACCOUNT: Limit = { scope: 'login', max: 5, windowMs: 15 * 60_000, lockMs: 15 * 60_000 }
export const LOGIN_PER_IP: Limit = { scope: 'login-ip', max: 30, windowMs: 15 * 60_000, lockMs: 15 * 60_000 }
export const SETUP_PER_IP: Limit = { scope: 'setup', max: 10, windowMs: 15 * 60_000, lockMs: 30 * 60_000 }

export function clientIp(req: Request): string {
  return (req.headers.get('cf-connecting-ip') ?? req.headers.get('x-real-ip') ?? 'local').slice(0, 64)
}
const limitKey = (l: Limit, parts: string[]) => sha256Hex(`${l.scope}:${parts.join(':')}`)

/** ms until the key is unlocked (0 = allowed). */
export async function lockedFor(db: D1Database, l: Limit, parts: string[]): Promise<number> {
  const row = await db.prepare('SELECT locked_until FROM auth_rate_limits WHERE key = ?').bind(await limitKey(l, parts)).first<{ locked_until: number }>()
  return row ? Math.max(0, row.locked_until - Date.now()) : 0
}

export async function recordFailure(db: D1Database, l: Limit, parts: string[]): Promise<void> {
  const key = await limitKey(l, parts)
  const now = Date.now()
  const row = await db.prepare('SELECT fails, window_start FROM auth_rate_limits WHERE key = ?').bind(key).first<{ fails: number; window_start: number }>()
  const inWindow = row && now - row.window_start < l.windowMs
  const fails = inWindow ? row.fails + 1 : 1
  const start = inWindow ? row.window_start : now
  const lockedUntil = fails >= l.max ? now + l.lockMs : 0
  await db
    .prepare(
      `INSERT INTO auth_rate_limits (key, fails, window_start, locked_until) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(key) DO UPDATE SET fails = ?2, window_start = ?3, locked_until = ?4`,
    )
    .bind(key, fails, start, lockedUntil)
    .run()
}

export async function clearFailures(db: D1Database, l: Limit, parts: string[]): Promise<void> {
  await db.prepare('DELETE FROM auth_rate_limits WHERE key = ?').bind(await limitKey(l, parts)).run()
}
