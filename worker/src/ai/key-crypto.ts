/**
 * Per-user AI provider API keys at rest: AES-256-GCM with a key derived (HKDF-SHA256) from the
 * AI_KEY_SECRET secret. The row identity (user id, provider, base URL) is bound as additional
 * authenticated data, so a ciphertext can't be moved to another user or endpoint.
 * Format: "v1.<base64url iv>.<base64url ciphertext+tag>". The plaintext never leaves the Worker.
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

export const AI_KEY_SECRET_MISSING = 'Per-user API keys are disabled on this deployment: the AI_KEY_SECRET secret is not set (see docs/SETUP.md, "AI providers").'

export class AiKeySecretMissingError extends Error {
  constructor() {
    super(AI_KEY_SECRET_MISSING)
  }
}

export const keySecretConfigured = (secret: string | undefined) => !!secret && secret.length >= 16

async function deriveKey(secret: string | undefined): Promise<CryptoKey> {
  if (!keySecretConfigured(secret)) throw new AiKeySecretMissingError()
  const base = await crypto.subtle.importKey('raw', te.encode(secret), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: te.encode('cloudleaf-ai'), info: te.encode('ai-provider-key-v1') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

const aad = (userId: string, provider: string, baseUrl: string) => te.encode(`${userId}\u0000${provider}\u0000${baseUrl}`)

export async function encryptApiKey(secret: string | undefined, userId: string, provider: string, baseUrl: string, apiKey: string): Promise<string> {
  const key = await deriveKey(secret)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(userId, provider, baseUrl) }, key, te.encode(apiKey))
  return `v1.${b64url(iv)}.${b64url(new Uint8Array(ct))}`
}

export async function decryptApiKey(secret: string | undefined, userId: string, provider: string, baseUrl: string, blob: string): Promise<string> {
  const [v, ivS, ctS] = blob.split('.')
  if (v !== 'v1' || !ivS || !ctS) throw new Error('unsupported key ciphertext')
  const key = await deriveKey(secret)
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(ivS), additionalData: aad(userId, provider, baseUrl) }, key, fromB64url(ctS))
  return td.decode(pt)
}

/** Last 4 characters, the only part of a stored key ever shown again. */
export const keyHint = (apiKey: string) => (apiKey.length >= 8 ? apiKey.slice(-4) : '')
