/**
 * Backups: bindings/secrets not (yet) in contracts.ts `Env`.
 *   BACKUP_DO        DurableObjectNamespace<BackupDO>  (wrangler: binding BACKUP_DO, class BackupDO, new_sqlite_classes)
 *   BACKUP_KEY_WRAP  secret (≥ 16 chars) that encrypts the stored backup key; falls back to GITHUB_TOKEN_KEY.
 */
import type { Env } from '../contracts'

export type BackupEnv = Env & {
  BACKUP_DO: DurableObjectNamespace<import('./do').BackupDO>
  BACKUP_KEY_WRAP?: string
}

export const benv = (e: Env) => e as BackupEnv

/** R2 staging keys (candidates for `R2Keys` in contracts.ts). Staging objects are deleted after use. */
export const BackupR2 = {
  /** encrypted archive being built / pushed */
  outgoing: (userId: string, runId: string) => `backup-staging/${userId}/out/${runId}.clbak`,
  /** uploaded or downloaded .clbak to restore */
  incoming: (userId: string, restoreId: string) => `backup-staging/${userId}/in/${restoreId}.clbak`,
  /** decrypted zip being imported */
  plain: (userId: string, restoreId: string) => `backup-staging/${userId}/in/${restoreId}.zip`,
}

/** R2 multipart part size used for staging (R2 needs equal-size parts except the last). */
export const STAGING_PART = 8 * 1024 * 1024
/** Max size of one GitHub blob part (GitHub rejects blobs > 100 MB). */
export const GITHUB_PART = 90_000_000
export const DEFAULT_RETENTION = 10
export const BACKUP_DIR = 'backups'
