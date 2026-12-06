/**
 * BackupDO — one per user (`user:<userId>`). Runs encrypted backups and restores as alarm-driven jobs:
 *
 *   backup:  building   zip of all projects → .clbak encryptor → R2 multipart staging (one invocation, streamed)
 *            uploading  one GitHub blob per ≤ 90 MB part (streamed from R2), resumable across alarms
 *            committing parts + manifest + retention in one commit → ok
 *   restore: fetching   (repo source) download parts into R2, verified by sha256, resumable
 *            decrypting .clbak → zip in R2 (streamed; any tampering aborts before anything is imported)
 *            importing  projects created one by one, resumable
 *   schedule: daily/weekly via the same alarm (stored-key mode only).
 *
 * Passphrase-derived keys and user-entered recovery keys live only in this object's memory, never in storage:
 * if the object is evicted mid-job, the job fails with "enter the passphrase/key again".
 * Job status for the UI lives in D1 (backup_runs / backup_restores).
 */
import { DurableObject } from 'cloudflare:workers'
import type { Env, SessionUser } from '../contracts'
import { getUserRow, toSessionUser } from '../api/db'
import { githubClient } from '../gitsync/config'
import { GitHubError } from '../gitsync/github'
import { loadToken } from '../gitsync/store'
import { newObjectId } from '../lib/ids'
import { writeArchive } from './archive'
import { backupKnobs, now } from './config'
import { BackupR2, benv } from './env'
import { ClbakError, ClbakReader, ClbakWriter, fromB64url, keyFingerprint, MODE_PASSPHRASE, MODE_STORED, parseRecoveryKey, pbkdf2, secretResolver } from './format'
import { unwrapBackupKey } from './keys'
import { backupPaths, buildManifest, commitBackup, createBlobStreamed, downloadBlob, resolveRemoteBackup } from './remote'
import { importArchive, type ImportState } from './restore'
import { readChunks, StagingSink } from './staging'
import {
  activeRun,
  getConfig,
  getRestore,
  getRun,
  insertRun,
  nextRun,
  patchConfig,
  patchRestore,
  patchRun,
  restoreView,
  runView,
  type ConfigRow,
  type PartInfo,
  type RestoreRow,
  type RunRow,
} from './store'
import { ZipReader } from './zip-reader'

export class BackupNotDeployedError extends Error {
  constructor() {
    super('Backups are not enabled on this server (missing BACKUP_DO Durable Object binding).')
  }
}

export function backupStub(env: Env, userId: string) {
  const ns = benv(env).BACKUP_DO
  if (!ns) throw new BackupNotDeployedError()
  return ns.getByName(`user:${userId}`)
}

type RestoreSecret = { key?: string; passphrase?: string; useStoredKey?: boolean }

interface RestoreState extends ImportState {
  useStoredKey?: boolean
  /** ciphertext sources in order (R2 keys) */
  sources: string[]
  /** repo source: parts still to download */
  remote?: { sha256: string | null; parts: Array<{ name: string; gitSha: string; size: number; sha256: string; done: boolean }> }
}

class UserError extends Error {}
class Yield extends Error {
  constructor(public at: number) {
    super('yield')
  }
}

const ACTIVE_RESTORE = "status IN ('queued', 'fetching', 'decrypting', 'importing')"
const STALE_MS = 6 * 3_600_000

export class BackupDO extends DurableObject<Env> {
  private sql: SqlStorage
  private chain: Promise<unknown> = Promise.resolve()
  /** in-memory only: passphrase-derived masters per run, restore secrets per restore */
  private runKeys = new Map<string, Uint8Array>()
  private restoreSecrets = new Map<string, RestoreSecret>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)')
  }

  // ---------- RPC ----------

  /** Start a backup now. Passphrase mode needs the passphrase (checked against the key fingerprint). */
  async startBackup(userId: string, opts: { trigger?: 'manual' | 'schedule'; passphrase?: string } = {}): Promise<{ ok: true; run: ReturnType<typeof runView> } | { ok: false; status: number; message: string }> {
    this.setUser(userId)
    return this.serial(async () => {
      const cfg = await getConfig(this.env, userId)
      if (!cfg) return { ok: false as const, status: 409, message: 'Backups are not set up yet.' }
      const active = await activeRun(this.env, userId)
      if (active) {
        if (now() - active.started_at < STALE_MS) return { ok: true as const, run: runView(active) }
        await patchRun(this.env, active.id, { status: 'error', error: 'Backup stalled and was abandoned.', finished_at: now() })
      }
      const id = newObjectId()
      if (cfg.key_mode === 'passphrase') {
        if (!opts.passphrase) return { ok: false as const, status: 400, message: 'Enter your backup passphrase.' }
        const master = await pbkdf2(opts.passphrase, fromB64url(cfg.kdf_salt!), cfg.kdf_iterations!)
        if ((await keyFingerprint(master)) !== cfg.key_fingerprint) return { ok: false as const, status: 403, message: 'Wrong passphrase.' }
        this.runKeys.set(id, master)
      }
      await insertRun(this.env, { id, user_id: userId, trigger: opts.trigger ?? 'manual', repo_full_name: cfg.repo_full_name, branch: cfg.branch, key_fingerprint: cfg.key_fingerprint, key_mode: cfg.key_mode, started_at: now() })
      await this.ctx.storage.setAlarm(now() + backupKnobs().kickDelayMs)
      return { ok: true as const, run: runView(await getRun(this.env, id)) }
    })
  }

  /** Start a prepared restore (row exists with status queued/fetching). Secrets stay in memory. */
  async startRestore(userId: string, restoreId: string, secret: RestoreSecret): Promise<{ ok: true; restore: ReturnType<typeof restoreView> } | { ok: false; status: number; message: string }> {
    this.setUser(userId)
    return this.serial(async () => {
      const r = await getRestore(this.env, restoreId)
      if (!r || r.user_id !== userId) return { ok: false as const, status: 404, message: 'Restore not found.' }
      if (secret.key) {
        try {
          parseRecoveryKey(secret.key)
        } catch (e) {
          return { ok: false as const, status: 400, message: (e as Error).message }
        }
      }
      if (!secret.useStoredKey) this.restoreSecrets.set(restoreId, secret)
      const state: RestoreState = r.state_json ? JSON.parse(r.state_json) : { done: [], current: null, sources: [] }
      state.useStoredKey = !!secret.useStoredKey
      await patchRestore(this.env, restoreId, { state_json: JSON.stringify(state) })
      await this.ctx.storage.setAlarm(now() + backupKnobs().kickDelayMs)
      return { ok: true as const, restore: restoreView(await getRestore(this.env, restoreId)) }
    })
  }

  /** Recompute the alarm after config changes. */
  async reschedule(userId: string): Promise<number | null> {
    this.setUser(userId)
    return this.serial(() => this.rearm(userId, null))
  }

  async debugState() {
    return { alarm: await this.ctx.storage.getAlarm(), runKeys: this.runKeys.size, restoreSecrets: this.restoreSecrets.size }
  }

  /** Test hook: simulate eviction (drop in-memory secrets). */
  async forgetMemory() {
    this.runKeys.clear()
    this.restoreSecrets.clear()
  }

  async alarm(): Promise<void> {
    const userId = this.kv('user')
    if (!userId) return
    await this.serial(async () => {
      const started = Date.now()
      let steps = 0
      const knobs = backupKnobs()
      // true = stop here and continue in a later alarm; each `false` lets one more resumable step run
      const budget = () => {
        if (Date.now() - started > knobs.budgetMs || (knobs.stepsPerInvocation > 0 && steps >= knobs.stepsPerInvocation)) return true
        steps++
        return false
      }
      let wakeAt: number | null = null
      const merge = (t: number | null) => {
        if (t != null) wakeAt = wakeAt == null ? t : Math.min(wakeAt, t)
      }

      // scheduled backup due?
      const cfg = await getConfig(this.env, userId)
      if (cfg && cfg.schedule !== 'off' && cfg.key_mode === 'stored' && cfg.next_run_at != null && cfg.next_run_at <= now()) {
        await patchConfig(this.env, userId, { next_run_at: nextRun(cfg.schedule, now()) })
        if (!(await activeRun(this.env, userId))) {
          await insertRun(this.env, { id: newObjectId(), user_id: userId, trigger: 'schedule', repo_full_name: cfg.repo_full_name, branch: cfg.branch, key_fingerprint: cfg.key_fingerprint, key_mode: cfg.key_mode, started_at: now() })
        }
      }

      const run = await activeRun(this.env, userId)
      if (run) merge(await this.advanceBackup(userId, run, budget))

      const restore = await this.env.DB.prepare(`SELECT * FROM backup_restores WHERE user_id = ? AND ${ACTIVE_RESTORE} ORDER BY started_at LIMIT 1`).bind(userId).first<RestoreRow>()
      if (restore) merge(await this.advanceRestore(userId, restore, budget))

      await this.rearm(userId, wakeAt)
    })
  }

  // ---------- internals ----------

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn)
    this.chain = p.catch(() => undefined)
    return p
  }
  private setUser(userId: string) {
    this.sql.exec("INSERT INTO kv (k, v) VALUES ('user', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", userId)
  }
  private kv(k: string): string | null {
    return (this.sql.exec<{ v: string }>('SELECT v FROM kv WHERE k = ?', k).toArray()[0]?.v as string | undefined) ?? null
  }

  private async rearm(userId: string, wakeAt: number | null): Promise<number | null> {
    const cfg = await getConfig(this.env, userId)
    const candidates = [wakeAt, cfg && cfg.schedule !== 'off' && cfg.key_mode === 'stored' ? cfg.next_run_at : null].filter((x): x is number => x != null)
    if (!candidates.length) {
      await this.ctx.storage.deleteAlarm()
      return null
    }
    const at = Math.max(Math.min(...candidates), now() + Math.min(500, backupKnobs().kickDelayMs || 500))
    await this.ctx.storage.setAlarm(at)
    return at
  }

  private async owner(userId: string): Promise<SessionUser> {
    const row = await getUserRow(this.env.DB, userId)
    if (!row) throw new UserError('User not found.')
    return toSessionUser(row)
  }

  private async github(userId: string) {
    const token = await loadToken(this.env, userId)
    if (!token) throw new UserError('No GitHub token is linked. Add a personal access token in the backup settings.')
    return githubClient(token)
  }

  /** Returns when to wake up again (null = nothing pending). */
  private async advanceBackup(userId: string, run: RunRow, yieldNow: () => boolean): Promise<number | null> {
    const fail = async (msg: string) => {
      this.runKeys.delete(run.id)
      this.sql.exec('DELETE FROM kv WHERE k = ?', `retry:${run.id}`)
      await patchRun(this.env, run.id, { status: 'error', error: msg.slice(0, 500), phase_text: null, finished_at: now() })
      await this.env.BLOBS.delete(BackupR2.outgoing(userId, run.id)).catch(() => {})
      return null
    }
    try {
      const cfg = await getConfig(this.env, userId)
      if (!cfg) return fail('Backups were turned off.')
      let r = run
      if (r.status === 'queued' || r.status === 'building') r = await this.build(userId, cfg, r)
      if (r.status === 'uploading') {
        const gh = await this.github(userId)
        const parts = JSON.parse(r.parts_json!) as PartInfo[]
        const key = BackupR2.outgoing(userId, r.id)
        let done = parts.filter(p => p.gitSha).length
        for (const p of parts) {
          if (p.gitSha) continue
          if (yieldNow()) throw new Yield(now() + 1000 + backupKnobs().kickDelayMs)
          await patchRun(this.env, r.id, { phase_text: `Uploading part ${done + 1} of ${parts.length} to GitHub` })
          const obj = await this.env.BLOBS.get(key, { range: { offset: p.offset, length: p.size } })
          if (!obj) return fail('The staged backup disappeared; please run the backup again.')
          p.gitSha = await createBlobStreamed(gh, r.repo_full_name!, obj.body, p.size)
          done++
          await patchRun(this.env, r.id, { parts_json: JSON.stringify(parts), parts_done: done, progress: 0.5 + 0.45 * (done / parts.length) })
        }
        await patchRun(this.env, r.id, { status: 'committing', phase_text: 'Committing to GitHub' })
        r = (await getRun(this.env, r.id))!
      }
      if (r.status === 'committing') {
        const gh = await this.github(userId)
        const parts = JSON.parse(r.parts_json!) as PartInfo[]
        const paths = backupPaths(r.started_at)
        const manifest = buildManifest({
          t: r.started_at,
          size: r.size!,
          sha256: r.sha256!,
          chunkSize: backupKnobs().chunkSize,
          keyMode: r.key_mode!,
          keyFingerprint: r.key_fingerprint!,
          iterations: r.key_mode === 'passphrase' ? cfg.kdf_iterations : null,
          projects: r.project_count ?? 0,
          parts,
        })
        const msg = `${r.trigger === 'schedule' ? 'Scheduled backup' : 'Backup'} ${paths.id}\n\n${r.project_count} projects, ${r.size} bytes encrypted (key ${r.key_fingerprint}).\nPushed by Cloudleaf.`
        const { commitSha } = await commitBackup(
          gh,
          r.repo_full_name!,
          r.branch!,
          parts.map(p => ({ path: `${paths.dir}/${p.name}`, sha: p.gitSha! })),
          { path: paths.manifest, content: JSON.stringify(manifest, null, 2) + '\n' },
          Math.max(1, cfg.retention),
          msg,
        )
        await patchRun(this.env, r.id, { status: 'ok', progress: 1, phase_text: null, commit_sha: commitSha, manifest_path: paths.manifest, finished_at: now(), error: null })
        await this.env.BLOBS.delete(BackupR2.outgoing(userId, r.id)).catch(() => {})
        this.sql.exec('DELETE FROM kv WHERE k = ?', `retry:${r.id}`)
      }
      return null
    } catch (e) {
      if (e instanceof Yield) return e.at
      if (e instanceof GitHubError && e.kind === 'rate-limit') {
        const at = now() + (e.retryAfter ?? 60) * 1000
        await patchRun(this.env, run.id, { phase_text: `GitHub rate limit reached; continuing at ${new Date(at).toISOString()}` })
        return at
      }
      if (e instanceof GitHubError && (e.kind === 'network' || (e.kind === 'other' && e.status >= 500))) {
        const attempts = Number(this.kv(`retry:${run.id}`) ?? 0) + 1
        this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', `retry:${run.id}`, String(attempts))
        if (attempts <= 5) {
          await patchRun(this.env, run.id, { phase_text: `GitHub error (${e.message.slice(0, 100)}); retrying` })
          return now() + 30_000 * attempts
        }
      }
      return fail(describeError(e))
    }
  }

  private async build(userId: string, cfg: ConfigRow, run: RunRow): Promise<RunRow> {
    let master = this.runKeys.get(run.id)
    if (run.key_mode === 'stored') {
      if (cfg.key_mode !== 'stored' || !cfg.key_enc || cfg.key_fingerprint !== run.key_fingerprint) throw new UserError('The backup key changed; start the backup again.')
      master = await unwrapBackupKey(benv(this.env), userId, cfg.key_enc)
    } else if (!master) {
      throw new UserError('The backup was interrupted; enter your passphrase and start it again.')
    }
    const knobs = backupKnobs()
    await patchRun(this.env, run.id, { status: 'building', progress: 0, phase_text: 'Preparing archive', error: null })
    const writer = await ClbakWriter.create(
      run.key_mode === 'passphrase' ? { mode: MODE_PASSPHRASE, master, kdfSalt: fromB64url(cfg.kdf_salt!), iterations: cfg.kdf_iterations! } : { mode: MODE_STORED, master },
      knobs.chunkSize,
    )
    const sink = new StagingSink(this.env.BLOBS, BackupR2.outgoing(userId, run.id), knobs.stagingPart, knobs.githubPart)
    let lastPatch = 0
    try {
      const { projects } = await writeArchive(
        this.env,
        userId,
        { includeHistory: !!cfg.include_history, now: run.started_at },
        async (chunk, final) => {
          for (const c of chunk.length ? await writer.push(chunk) : []) await sink.write(c)
          if (final) for (const c of await writer.finish()) await sink.write(c)
        },
        async (done, total, text) => {
          if (Date.now() - lastPatch < 1500) return
          lastPatch = Date.now()
          await patchRun(this.env, run.id, { progress: 0.5 * Math.min(1, done / total), phase_text: text })
        },
      )
      const res = await sink.complete()
      const paths = backupPaths(run.started_at)
      res.parts.forEach((p, i) => (p.name = paths.part(i)))
      await patchRun(this.env, run.id, {
        status: 'uploading',
        progress: 0.5,
        phase_text: 'Uploading to GitHub',
        size: res.size,
        sha256: res.sha256,
        plain_size: writer.bytesIn,
        parts_json: JSON.stringify(res.parts),
        parts_done: 0,
        project_count: projects,
      })
      this.runKeys.delete(run.id)
      return (await getRun(this.env, run.id))!
    } catch (e) {
      await sink.abort()
      throw e
    }
  }

  private async advanceRestore(userId: string, r: RestoreRow, yieldNow: () => boolean): Promise<number | null> {
    const state: RestoreState = r.state_json ? JSON.parse(r.state_json) : { done: [], current: null, sources: [] }
    const cleanup = async () => {
      for (const k of state.sources) await this.env.BLOBS.delete(k).catch(() => {})
      await this.env.BLOBS.delete(BackupR2.plain(userId, r.id)).catch(() => {})
    }
    const fail = async (msg: string) => {
      this.restoreSecrets.delete(r.id)
      await patchRestore(this.env, r.id, { status: 'error', error: msg.slice(0, 500), phase_text: null, finished_at: now(), state_json: JSON.stringify(state) })
      await cleanup()
      return null
    }
    const save = (p: Partial<RestoreRow>) => patchRestore(this.env, r.id, { ...p, state_json: JSON.stringify(state) })
    let status = r.status
    try {
      if (status === 'queued') status = r.source === 'repo' ? 'fetching' : 'decrypting'
      if (status === 'fetching') {
        const cfg = await getConfig(this.env, userId)
        if (!cfg) return fail('Backups are not configured.')
        const gh = await this.github(userId)
        if (!state.remote) {
          const { manifest, parts } = await resolveRemoteBackup(gh, cfg.repo_full_name, cfg.branch, r.source_ref!)
          state.remote = { sha256: manifest.sha256, parts: parts.map(p => ({ name: p.name, gitSha: p.gitSha, size: p.size, sha256: p.sha256, done: false })) }
          state.sources = parts.map((_p, i) => `${BackupR2.incoming(userId, r.id)}.part${i + 1}`)
          await save({ status: 'fetching', phase_text: 'Downloading backup from GitHub' })
        }
        const parts = state.remote.parts
        for (let i = 0; i < parts.length; i++) {
          if (parts[i].done) continue
          if (yieldNow()) throw new Yield(now() + 1000 + backupKnobs().kickDelayMs)
          const sink = new StagingSink(this.env.BLOBS, state.sources[i], backupKnobs().stagingPart, Number.MAX_SAFE_INTEGER)
          try {
            const body = await downloadBlob(gh, cfg.repo_full_name, parts[i].gitSha)
            const reader = body.getReader()
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              await sink.write(value)
            }
            const res = await sink.complete()
            if (res.size !== parts[i].size || res.sha256 !== parts[i].sha256) return fail(`Backup part ${parts[i].name} is corrupted (checksum mismatch).`)
          } catch (e) {
            await sink.abort()
            throw e
          }
          parts[i].done = true
          await save({ progress: 0.3 * ((i + 1) / parts.length), phase_text: `Downloaded part ${i + 1} of ${parts.length}` })
        }
        status = 'decrypting'
      }
      if (status === 'decrypting') {
        await save({ status: 'decrypting', phase_text: 'Decrypting', progress: 0.3 })
        const secret = this.restoreSecrets.get(r.id)
        let resolver
        if (state.useStoredKey) {
          const cfg = await getConfig(this.env, userId)
          if (!cfg?.key_enc) return fail('There is no stored backup key; enter the recovery key instead.')
          const stored = await unwrapBackupKey(benv(this.env), userId, cfg.key_enc)
          resolver = secretResolver({ stored })
        } else if (secret) {
          resolver = secretResolver({ key: secret.key ? parseRecoveryKey(secret.key) : undefined, passphrase: secret.passphrase })
        } else {
          return fail('The restore was interrupted; start it again and re-enter the key or passphrase.')
        }
        const reader = new ClbakReader(resolver)
        const out = new StagingSink(this.env.BLOBS, BackupR2.plain(userId, r.id), backupKnobs().stagingPart, Number.MAX_SAFE_INTEGER)
        const whole = new crypto.DigestStream('SHA-256')
        const ww = whole.getWriter()
        try {
          for (const key of state.sources) {
            for await (const chunk of readChunks(this.env.BLOBS, key)) {
              await ww.write(chunk)
              for (const p of await reader.push(chunk)) await out.write(p)
            }
          }
          for (const p of await reader.finish()) await out.write(p)
          await ww.close()
          const sha = [...new Uint8Array(await whole.digest)].map(b => b.toString(16).padStart(2, '0')).join('')
          if (state.remote?.sha256 && sha !== state.remote.sha256) throw new ClbakError('tampered', 'The backup does not match its manifest checksum.')
          await out.complete()
        } catch (e) {
          await out.abort()
          throw e
        }
        this.restoreSecrets.delete(r.id)
        for (const k of state.sources) await this.env.BLOBS.delete(k).catch(() => {})
        state.sources = []
        status = 'importing'
        await save({ status: 'importing', phase_text: 'Importing projects', progress: 0.5 })
      }
      if (status === 'importing') {
        const zip = await ZipReader.open(this.env.BLOBS, BackupR2.plain(userId, r.id))
        const owner = await this.owner(userId)
        const res = await importArchive(
          this.env,
          owner,
          zip,
          state,
          { keepNames: !!r.keep_names, now: r.started_at },
          (s, progress, text) => patchRestore(this.env, r.id, { state_json: JSON.stringify(s), progress: 0.5 + 0.5 * progress, phase_text: text }),
          yieldNow,
        )
        if (res === 'yield') return now() + 1000 + backupKnobs().kickDelayMs
        await save({ status: 'ok', progress: 1, phase_text: null, finished_at: now(), error: null })
        await cleanup()
      }
      return null
    } catch (e) {
      if (e instanceof Yield) {
        await save({ status })
        return e.at
      }
      if (e instanceof GitHubError && e.kind === 'rate-limit') {
        const at = now() + (e.retryAfter ?? 60) * 1000
        await save({ status, phase_text: `GitHub rate limit reached; continuing at ${new Date(at).toISOString()}` })
        return at
      }
      return fail(describeError(e))
    }
  }
}

function describeError(e: unknown): string {
  if (e instanceof ClbakError || e instanceof UserError) return e.message
  if (e instanceof GitHubError) {
    if (e.kind === 'auth') return 'GitHub rejected the access token (expired or revoked). Paste a new token in the backup settings.'
    if (e.kind === 'not-found') return 'Backup repository or branch not found, or the token has no access to it.'
    if (e.kind === 'forbidden') return `GitHub refused the request: the token needs "Contents: Read and write" on the backup repository. (${e.message.slice(0, 150)})`
    return `GitHub error: ${e.message.slice(0, 300)}`
  }
  console.error('backup job failed', (e as Error)?.stack ?? e)
  return 'Backup job failed: ' + ((e as Error)?.message ?? 'unknown error').slice(0, 300)
}
