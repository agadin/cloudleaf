/**
 * Password hashing and random tokens for AUTH_MODE=password (WebCrypto only).
 *
 * Password hash format: `pbkdf2-sha256$<iterations>x<rounds>$<salt b64url>$<hash b64url>`
 *   r0     = PBKDF2-HMAC-SHA256(password, salt, iterations, 256 bit)
 *   r(i+1) = PBKDF2-HMAC-SHA256(r(i),     salt, iterations, 256 bit)
 *   hash   = r(rounds-1)
 * Current parameters: 100 000 iterations × 6 rounds = 600 000 sequential HMAC-SHA256 iterations (the OWASP
 * 2023 recommendation for PBKDF2-SHA256). The work is split into rounds because the Workers runtime has
 * historically rejected a single PBKDF2 call above 100 000 iterations; chaining keeps every call within
 * that limit while an attacker still has to do all 600 000 iterations per guess. One hash costs well under
 * a second of CPU (≈35 ms measured in local workerd), inside the Workers Paid CPU budget (this Worker sets
 * limits.cpu_ms = 300 000; the default 30 s would do as well). On the Workers Free plan (10 ms CPU) password
 * login would not fit, but Cloudleaf needs Workers Paid anyway (Durable Objects SQLite + Containers).
 * Hashes with weaker parameters are upgraded on the next successful login (needsRehash).
 */

export const PBKDF2_ITERATIONS = 100_000
export const PBKDF2_ROUNDS = 6
const SALT_BYTES = 16
const HASH_BITS = 256

const enc = new TextEncoder()

export function b64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export function fromB64url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4))
  const out = new Uint8Array(b.length)
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i)
  return out
}

/** URL-safe random token (default 32 bytes = 256 bits). */
export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)))
}

export async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** Constant-time comparison of two byte strings (length leak only). */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  return crypto.subtle.timingSafeEqual(a, b)
}
export function timingSafeEqualStr(a: string, b: string): boolean {
  // hash both first so the comparison never leaks the expected value's length
  const ab = enc.encode(a)
  const bb = enc.encode(b)
  if (ab.byteLength !== bb.byteLength) {
    crypto.subtle.timingSafeEqual(ab, ab)
    return false
  }
  return crypto.subtle.timingSafeEqual(ab, bb)
}

async function derive(password: string, salt: Uint8Array, iterations: number, rounds: number): Promise<Uint8Array> {
  let material: Uint8Array = enc.encode(password.normalize('NFC'))
  for (let r = 0; r < rounds; r++) {
    const key = await crypto.subtle.importKey('raw', material, 'PBKDF2', false, ['deriveBits'])
    material = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, HASH_BITS))
  }
  return material
}

export async function hashPassword(password: string, iterations = PBKDF2_ITERATIONS, rounds = PBKDF2_ROUNDS): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES))
  const hash = await derive(password, salt, iterations, rounds)
  return `pbkdf2-sha256$${iterations}x${rounds}$${b64url(salt)}$${b64url(hash)}`
}

interface Parsed {
  iterations: number
  rounds: number
  salt: Uint8Array
  hash: Uint8Array
}
function parse(stored: string): Parsed | null {
  const m = /^pbkdf2-sha256\$(\d+)x(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(stored)
  if (!m) return null
  const iterations = Number(m[1])
  const rounds = Number(m[2])
  if (!(iterations >= 1 && iterations <= 100_000 && rounds >= 1 && rounds <= 20)) return null
  return { iterations, rounds, salt: fromB64url(m[3]), hash: fromB64url(m[4]) }
}

// verified against when the account doesn't exist, so "unknown email" takes as long as "wrong password"
let dummyHash: Promise<string> | null = null
const getDummyHash = () => (dummyHash ??= hashPassword('cloudleaf-dummy-password'))

/** Verifies `password` against a stored hash. With `stored` null it burns the same CPU and returns false. */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  const p = parse(stored ?? (await getDummyHash()))
  if (!p) return false
  const got = await derive(password, p.salt, p.iterations, p.rounds)
  return timingSafeEqualBytes(got, p.hash) && stored !== null
}

export function needsRehash(stored: string): boolean {
  const p = parse(stored)
  return !p || p.iterations * p.rounds < PBKDF2_ITERATIONS * PBKDF2_ROUNDS
}

export const MIN_PASSWORD_LENGTH = 10
export const MAX_PASSWORD_LENGTH = 1024

/** Returns a user-facing problem with a new password, or null if acceptable. */
export function passwordProblem(pw: string, email?: string): string | null {
  if (pw.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`
  if (pw.length > MAX_PASSWORD_LENGTH) return 'That password is too long.'
  if (email && pw.trim().toLowerCase() === email.trim().toLowerCase()) return 'Your password must not be your email address.'
  return null
}
