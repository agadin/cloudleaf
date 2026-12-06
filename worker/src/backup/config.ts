/** Runtime knobs + test hooks for backups (tests run the DO in the same isolate and shrink these). */
import { DEFAULT_CHUNK } from './format'
import { GITHUB_PART, STAGING_PART } from './env'

export interface BackupKnobs {
  /** plaintext bytes per AES-GCM chunk */
  chunkSize: number
  /** max bytes per GitHub part */
  githubPart: number
  /** R2 multipart part size for staging (≥ 5 MiB in production) */
  stagingPart: number
  /** wall-clock budget for resumable loops (part uploads, downloads, import) in one alarm invocation */
  budgetMs: number
  /** test hook: force a yield after this many resumable steps (0 = never) */
  stepsPerInvocation: number
  /** delay before a queued job / a yielded job continues (tests set it high and drive alarms by hand) */
  kickDelayMs: number
  now: () => number
}

const DEFAULTS: BackupKnobs = {
  chunkSize: DEFAULT_CHUNK,
  githubPart: GITHUB_PART,
  stagingPart: STAGING_PART,
  budgetMs: 5 * 60_000,
  stepsPerInvocation: 0,
  kickDelayMs: 0,
  now: () => Date.now(),
}

let knobs: BackupKnobs = { ...DEFAULTS }

export function setBackupHooks(h: Partial<BackupKnobs> = {}) {
  knobs = { ...DEFAULTS, ...h }
}
export const backupKnobs = () => knobs
export const now = () => knobs.now()
