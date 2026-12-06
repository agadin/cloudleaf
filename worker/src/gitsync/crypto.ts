/**
 * PAT encryption at rest: AES-256-GCM with a key derived (HKDF-SHA256) from the GITHUB_TOKEN_KEY secret.
 * The user id is bound as additional authenticated data so a ciphertext can't be replayed for another user.
 * Format: "v1.<base64url iv>.<base64url ciphertext+tag>".
 */

const te = new TextEncoder()
const td = new TextDecoder()

function b64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function fromB64url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4))
  const out = new Uint8Array(b.length)
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i)
  return out
}

export class TokenKeyMissingError extends Error {
  constructor() {
    super('GITHUB_TOKEN_KEY secret is not configured')
  }
}

async function deriveKey(secret: string | undefined): Promise<CryptoKey> {
  if (!secret || secret.length < 16) throw new TokenKeyMissingError()
  const base = await crypto.subtle.importKey('raw', te.encode(secret), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: te.encode('cloudleaf-gitsync'), info: te.encode('github-token-v1') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export async function encryptToken(secret: string | undefined, userId: string, token: string): Promise<string> {
  const key = await deriveKey(secret)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(userId) }, key, te.encode(token))
  return `v1.${b64url(iv)}.${b64url(new Uint8Array(ct))}`
}

export async function decryptToken(secret: string | undefined, userId: string, blob: string): Promise<string> {
  const [v, ivS, ctS] = blob.split('.')
  if (v !== 'v1' || !ivS || !ctS) throw new Error('unsupported token ciphertext')
  const key = await deriveKey(secret)
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(ivS), additionalData: te.encode(userId) }, key, fromB64url(ctS))
  return td.decode(pt)
}

/** Shape check for GitHub tokens (fine-grained `github_pat_…`, classic `ghp_…`). Never echo the value. */
export function looksLikeGitHubToken(s: unknown): s is string {
  return typeof s === 'string' && /^(github_pat_[A-Za-z0-9_]{20,255}|gh[pousr]_[A-Za-z0-9]{20,255})$/.test(s)
}
