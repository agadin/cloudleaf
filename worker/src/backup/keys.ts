/**
 * Stored backup key at rest: AES-256-GCM under a key derived (HKDF-SHA256) from the BACKUP_KEY_WRAP secret,
 * or GITHUB_TOKEN_KEY when BACKUP_KEY_WRAP is not set. The user id is AAD. The secret used is recorded in the
 * ciphertext ("v1.w." = BACKUP_KEY_WRAP, "v1.g." = GITHUB_TOKEN_KEY) so adding BACKUP_KEY_WRAP later keeps
 * old wrapped keys readable (rotate the backup key to re-wrap under the new secret).
 */
import { b64url, fromB64url } from './format'
import type { BackupEnv } from './env'

const te = new TextEncoder()

export class WrapKeyMissingError extends Error {
  constructor() {
    super('Backups are not configured on the server: set the BACKUP_KEY_WRAP (or GITHUB_TOKEN_KEY) secret.')
  }
}

function pickSecret(env: BackupEnv, which?: 'w' | 'g'): { which: 'w' | 'g'; secret: string } {
  const w = env.BACKUP_KEY_WRAP
  const g = env.GITHUB_TOKEN_KEY
  if (which === 'w' || (!which && w && w.length >= 16)) {
    if (!w || w.length < 16) throw new WrapKeyMissingError()
    return { which: 'w', secret: w }
  }
  if (!g || g.length < 16) throw new WrapKeyMissingError()
  return { which: 'g', secret: g }
}

async function wrapKey(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', te.encode(secret), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: te.encode('cloudleaf-backup'), info: te.encode('backup-key-wrap-v1') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export function canWrap(env: BackupEnv) {
  try {
    pickSecret(env)
    return true
  } catch {
    return false
  }
}

export async function wrapBackupKey(env: BackupEnv, userId: string, key: Uint8Array): Promise<string> {
  const { which, secret } = pickSecret(env)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(`backup:${userId}`) }, await wrapKey(secret), key)
  return `v1.${which}.${b64url(iv)}.${b64url(new Uint8Array(ct))}`
}

export async function unwrapBackupKey(env: BackupEnv, userId: string, blob: string): Promise<Uint8Array> {
  const [v, which, ivS, ctS] = blob.split('.')
  if (v !== 'v1' || (which !== 'w' && which !== 'g') || !ivS || !ctS) throw new Error('unsupported wrapped key')
  const { secret } = pickSecret(env, which)
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(ivS), additionalData: te.encode(`backup:${userId}`) }, await wrapKey(secret), fromB64url(ctS))
  return new Uint8Array(pt)
}
