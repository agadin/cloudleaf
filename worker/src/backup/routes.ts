/**
 * Encrypted backups HTTP API (mounted at "/" in worker/src/index.ts: `app.route('/', backupApp)`), all under /api/cloudleaf/backup:
 *
 *   GET    /status                       config + last/current run + latest restore (polled by BackupButton)
 *   GET    /repos                        repositories visible to the stored GitHub PAT
 *   POST   /setup                        {repo | createRepo, branch?, keyMode, passphrase?, schedule, retention?} → recovery key ONCE
 *   POST   /confirm-key                  {fingerprint} user saved the recovery key
 *   POST   /settings                     {repo?, branch?, schedule?, retention?, includeHistory?}
 *   POST   /rotate-key                   {keyMode, passphrase?} → new recovery key ONCE
 *   POST   /run                          {passphrase?} back up now
 *   GET    /runs                         backup history
 *   GET    /remote                       backups present in the repository (from manifests)
 *   DELETE /                             turn backups off (forget the stored key; GitHub data untouched)
 *   POST   /restore/upload               {size} → {uploadId, partSize}   browser uploads a .clbak in parts
 *   PUT    /restore/upload/:id/:part     raw part bytes
 *   POST   /restore/upload/:id/complete
 *   POST   /restore                      {upload | manifestPath, key? | passphrase? | useStoredKey?}
 *   GET    /restore/:id                  restore progress
 */
import { Hono } from 'hono'
import type { AppEnv, Env } from '../contracts'
import { ApiError } from '../api/ops'
import { githubClient } from '../gitsync/config'
import { TokenKeyMissingError } from '../gitsync/crypto'
import { GitHubError, isValidBranchName, isValidRepoFullName, isValidRepoName, type GitHubClient } from '../gitsync/github'
import { loadToken, tokenInfo } from '../gitsync/store'
import { newObjectId } from '../lib/ids'
import { BackupNotDeployedError, backupStub } from './do'
import { BackupR2, benv, DEFAULT_RETENTION, STAGING_PART } from './env'
import { b64url, keyFingerprint, pbkdf2, PBKDF2_ITERATIONS, randomKey } from './format'
import { canWrap, WrapKeyMissingError, wrapBackupKey } from './keys'
import { listRemoteBackups } from './remote'
import {
  activeRun,
  configView,
  deleteConfig,
  getConfig,
  getRestore,
  insertRestore,
  isSchedule,
  lastSuccessfulRun,
  latestRestore,
  latestRun,
  listRuns,
  nextRun,
  patchConfig,
  patchRestore,
  putConfig,
  restoreView,
  runView,
  type ConfigRow,
  type KeyMode,
  type Schedule,
} from './store'

export const backupApp = new Hono<AppEnv>()
const B = '/api/cloudleaf/backup'
const MIN_PASSPHRASE = 12
const MAX_RESTORE_BYTES = 8 * 1024 ** 3

backupApp.onError((err, c) => {
  if (err instanceof ApiError) return c.json((err.body ?? { message: err.message }) as any, err.status as any)
  if (err instanceof TokenKeyMissingError || err instanceof WrapKeyMissingError || err instanceof BackupNotDeployedError) return c.json({ message: err.message }, 500)
  if (err instanceof GitHubError) {
    const status = err.kind === 'rate-limit' ? 429 : err.kind === 'auth' ? 401 : err.kind === 'not-found' ? 404 : err.kind === 'forbidden' ? 403 : 502
    return c.json({ message: err.kind === 'auth' ? 'GitHub rejected the access token (expired or revoked?).' : err.message }, status)
  }
  console.error('backup route error', c.req.method, c.req.path, (err as Error)?.message)
  return c.json({ message: 'internal error' }, 500)
})

const fail = (status: number, message: string) => new ApiError(status, { message })

async function body(c: { req: { json: () => Promise<any> } }): Promise<Record<string, any>> {
  try {
    const b = await c.req.json()
    return b && typeof b === 'object' ? b : {}
  } catch {
    return {}
  }
}

async function gh(env: Env, userId: string): Promise<GitHubClient> {
  const token = await loadToken(env, userId)
  if (!token) throw fail(401, 'Link a GitHub personal access token first.')
  return githubClient(token)
}

async function newKey(env: Env, userId: string, mode: KeyMode, passphrase: unknown) {
  if (mode === 'stored') {
    if (!canWrap(benv(env))) throw new WrapKeyMissingError()
    const key = randomKey()
    return {
      recoveryKey: b64url(key),
      fields: { key_mode: 'stored' as const, key_enc: await wrapBackupKey(benv(env), userId, key), key_fingerprint: await keyFingerprint(key), kdf_salt: null, kdf_iterations: null, key_confirmed_at: null },
    }
  }
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) throw fail(400, `The passphrase must have at least ${MIN_PASSPHRASE} characters.`)
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const master = await pbkdf2(passphrase, salt, PBKDF2_ITERATIONS)
  return {
    recoveryKey: null,
    fields: { key_mode: 'passphrase' as const, key_enc: null, key_fingerprint: await keyFingerprint(master), kdf_salt: b64url(salt), kdf_iterations: PBKDF2_ITERATIONS, key_confirmed_at: Date.now() },
  }
}

async function checkRepo(client: GitHubClient, repo: string) {
  const info = await client.getRepo(repo).catch(e => {
    if (e instanceof GitHubError && e.kind === 'not-found') throw fail(404, `Repository ${repo} not found, or the token has no access to it.`)
    throw e
  })
  if (info.canPush === false) throw fail(403, `The token cannot push to ${repo}. Give it "Contents: Read and write" on that repository.`)
  return info
}

const reschedule = (env: Env, userId: string) => backupStub(env, userId).reschedule(userId)

// ---------- status ----------

backupApp.get(`${B}/status`, async c => {
  const uid = c.var.user.id
  const [cfg, tok, cur, last, restore] = await Promise.all([getConfig(c.env, uid), tokenInfo(c.env, uid), latestRun(c.env, uid), lastSuccessfulRun(c.env, uid), latestRestore(c.env, uid)])
  return c.json({
    github: { linked: !!tok, login: tok?.login ?? null },
    configured: !!cfg,
    config: configView(cfg),
    lastSuccess: runView(last),
    current: runView(cur),
    restore: restoreView(restore),
  })
})

backupApp.get(`${B}/repos`, async c => {
  const client = await gh(c.env, c.var.user.id)
  const repos = await client.listRepos()
  return c.json({ repos: repos.map(r => ({ fullName: r.fullName, defaultBranch: r.defaultBranchName, private: r.private })), canCreate: null })
})

backupApp.get(`${B}/runs`, async c => c.json({ runs: (await listRuns(c.env, c.var.user.id)).map(runView) }))

backupApp.get(`${B}/remote`, async c => {
  const cfg = await getConfig(c.env, c.var.user.id)
  if (!cfg) return c.json({ backups: [] })
  const client = await gh(c.env, c.var.user.id)
  return c.json({ backups: await listRemoteBackups(client, cfg.repo_full_name, cfg.branch) })
})

// ---------- setup / settings ----------

backupApp.post(`${B}/setup`, async c => {
  const uid = c.var.user.id
  const b = await body(c)
  if (await getConfig(c.env, uid)) throw fail(409, 'Backups are already set up. Change them in the backup settings.')
  const keyMode: KeyMode = b.keyMode === 'passphrase' ? 'passphrase' : 'stored'
  let schedule: Schedule = isSchedule(b.schedule) ? b.schedule : 'daily'
  if (keyMode === 'passphrase') schedule = 'off'
  const retention = Number.isInteger(b.retention) && b.retention >= 1 && b.retention <= 1000 ? b.retention : DEFAULT_RETENTION
  const client = await gh(c.env, uid)
  let repo: string
  let defaultBranch: string
  if (b.createRepo != null) {
    if (!isValidRepoName(b.createRepo)) throw fail(400, 'Invalid repository name.')
    try {
      const info = await client.createRepo({ name: b.createRepo, isPublic: false, description: 'Encrypted Cloudleaf backups' })
      repo = info.fullName
      defaultBranch = info.defaultBranch
    } catch (e) {
      if (e instanceof GitHubError && e.kind === 'forbidden')
        throw fail(403, 'The token may not create repositories. Create a private repository on GitHub (or give the token "Administration: Read and write") and pick it instead.')
      if (e instanceof GitHubError && e.kind === 'validation') {
        // already exists: use it if we can push
        const login = (await tokenInfo(c.env, uid))?.login
        if (!login) throw e
        const info = await checkRepo(client, `${login}/${b.createRepo}`)
        repo = info.fullName
        defaultBranch = info.defaultBranch
      } else throw e
    }
  } else {
    if (!isValidRepoFullName(b.repo)) throw fail(400, 'Choose a repository (owner/name).')
    const info = await checkRepo(client, b.repo)
    repo = info.fullName
    defaultBranch = info.defaultBranch
  }
  const branch = b.branch == null || b.branch === '' ? defaultBranch : b.branch
  if (!isValidBranchName(branch)) throw fail(400, 'Invalid branch name.')
  const { recoveryKey, fields } = await newKey(c.env, uid, keyMode, b.passphrase)
  const t = Date.now()
  await putConfig(c.env, {
    user_id: uid,
    repo_full_name: repo,
    branch,
    schedule,
    retention,
    include_history: 0,
    ...fields,
    key_created_at: t,
    next_run_at: nextRun(schedule, t),
  })
  await reschedule(c.env, uid)
  return c.json({ recoveryKey, fingerprint: fields.key_fingerprint, repo })
})

backupApp.post(`${B}/confirm-key`, async c => {
  const cfg = await getConfig(c.env, c.var.user.id)
  if (!cfg) throw fail(404, 'Backups are not set up.')
  const b = await body(c)
  if (b.fingerprint !== cfg.key_fingerprint) throw fail(409, 'The key changed in the meantime; reload the page.')
  await patchConfig(c.env, c.var.user.id, { key_confirmed_at: Date.now() })
  return c.json({ ok: true })
})

backupApp.post(`${B}/settings`, async c => {
  const uid = c.var.user.id
  const cfg = await getConfig(c.env, uid)
  if (!cfg) throw fail(404, 'Backups are not set up.')
  const b = await body(c)
  const patch: Partial<ConfigRow> = {}
  if (b.repo != null && b.repo !== cfg.repo_full_name) {
    if (!isValidRepoFullName(b.repo)) throw fail(400, 'Invalid repository.')
    const info = await checkRepo(await gh(c.env, uid), b.repo)
    patch.repo_full_name = info.fullName
    if (b.branch == null || b.branch === cfg.branch) patch.branch = info.defaultBranch
  }
  if (b.branch != null && b.branch !== cfg.branch) {
    if (!isValidBranchName(b.branch)) throw fail(400, 'Invalid branch name.')
    patch.branch = b.branch
  }
  if (b.schedule != null) {
    if (!isSchedule(b.schedule)) throw fail(400, 'Invalid schedule.')
    if (b.schedule !== 'off' && cfg.key_mode === 'passphrase') throw fail(400, 'Scheduled backups need the recovery-key mode (a passphrase is never stored).')
    if (b.schedule !== cfg.schedule) {
      patch.schedule = b.schedule
      patch.next_run_at = nextRun(b.schedule, Date.now())
    }
  }
  if (b.retention != null) {
    const n = Number(b.retention)
    if (!Number.isInteger(n) || n < 1 || n > 1000) throw fail(400, 'Retention must be between 1 and 1000 backups.')
    patch.retention = n
  }
  if (b.includeHistory != null) patch.include_history = b.includeHistory ? 1 : 0
  await patchConfig(c.env, uid, patch)
  await reschedule(c.env, uid)
  return c.json({ config: configView(await getConfig(c.env, uid)) })
})

backupApp.post(`${B}/rotate-key`, async c => {
  const uid = c.var.user.id
  const cfg = await getConfig(c.env, uid)
  if (!cfg) throw fail(404, 'Backups are not set up.')
  if (await activeRun(c.env, uid)) throw fail(409, 'Wait for the running backup to finish.')
  const b = await body(c)
  const keyMode: KeyMode = b.keyMode === 'passphrase' ? 'passphrase' : 'stored'
  const { recoveryKey, fields } = await newKey(c.env, uid, keyMode, b.passphrase)
  await patchConfig(c.env, uid, {
    ...fields,
    key_created_at: Date.now(),
    ...(keyMode === 'passphrase' ? { schedule: 'off' as const, next_run_at: null } : {}),
  })
  await reschedule(c.env, uid)
  return c.json({ recoveryKey, fingerprint: fields.key_fingerprint })
})

backupApp.delete(B, async c => {
  await deleteConfig(c.env, c.var.user.id)
  await reschedule(c.env, c.var.user.id)
  return c.json({ ok: true })
})

backupApp.post(`${B}/run`, async c => {
  const b = await body(c)
  const r = await backupStub(c.env, c.var.user.id).startBackup(c.var.user.id, { trigger: 'manual', passphrase: typeof b.passphrase === 'string' ? b.passphrase : undefined })
  if (!r.ok) throw fail(r.status, r.message)
  return c.json({ run: r.run })
})

// ---------- restore ----------

backupApp.post(`${B}/restore/upload`, async c => {
  const uid = c.var.user.id
  const b = await body(c)
  const size = Number(b.size)
  if (!Number.isFinite(size) || size <= 0 || size > MAX_RESTORE_BYTES) throw fail(400, 'Invalid backup file size.')
  const id = newObjectId()
  const up = await c.env.BLOBS.createMultipartUpload(BackupR2.incoming(uid, id))
  await insertRestore(c.env, { id, user_id: uid, source: 'upload', source_ref: null, status: 'uploading', upload_id: up.uploadId, upload_size: size })
  return c.json({ uploadId: id, partSize: STAGING_PART })
})

async function uploadRow(c: { env: Env; var: { user: { id: string } } }, id: string) {
  const r = await getRestore(c.env, id)
  if (!r || r.user_id !== c.var.user.id) throw fail(404, 'Upload not found.')
  return r
}

backupApp.put(`${B}/restore/upload/:id/:part`, async c => {
  const r = await uploadRow(c, c.req.param('id'))
  if (r.status !== 'uploading' || !r.upload_id) throw fail(409, 'Upload already finished.')
  const n = Number(c.req.param('part'))
  if (!Number.isInteger(n) || n < 1 || n > 10_000) throw fail(400, 'Invalid part number.')
  const bytes = new Uint8Array(await c.req.arrayBuffer())
  if (!bytes.length || bytes.length > STAGING_PART) throw fail(400, 'Invalid part size.')
  const up = c.env.BLOBS.resumeMultipartUpload(BackupR2.incoming(r.user_id, r.id), r.upload_id)
  const part = await up.uploadPart(n, bytes)
  const parts = (JSON.parse(r.upload_parts_json ?? '[]') as R2UploadedPart[]).filter(p => p.partNumber !== n)
  parts.push({ partNumber: part.partNumber, etag: part.etag })
  await patchRestore(c.env, r.id, { upload_parts_json: JSON.stringify(parts) })
  return c.json({ ok: true })
})

backupApp.post(`${B}/restore/upload/:id/complete`, async c => {
  const r = await uploadRow(c, c.req.param('id'))
  if (r.status !== 'uploading' || !r.upload_id) throw fail(409, 'Upload already finished.')
  const parts = (JSON.parse(r.upload_parts_json ?? '[]') as R2UploadedPart[]).sort((a, b) => a.partNumber - b.partNumber)
  if (!parts.length || parts.some((p, i) => p.partNumber !== i + 1)) throw fail(400, 'Some parts are missing.')
  const key = BackupR2.incoming(r.user_id, r.id)
  await c.env.BLOBS.resumeMultipartUpload(key, r.upload_id).complete(parts)
  const head = await c.env.BLOBS.head(key)
  if (!head || head.size !== r.upload_size) throw fail(400, 'Upload incomplete (size mismatch).')
  await patchRestore(c.env, r.id, { status: 'uploaded', upload_id: null, state_json: JSON.stringify({ done: [], current: null, sources: [key] }) })
  return c.json({ ok: true })
})

backupApp.post(`${B}/restore`, async c => {
  const uid = c.var.user.id
  const b = await body(c)
  const active = await c.env.DB.prepare("SELECT id FROM backup_restores WHERE user_id = ? AND status IN ('queued', 'fetching', 'decrypting', 'importing')").bind(uid).first()
  if (active) throw fail(409, 'A restore is already running.')
  const secret = {
    key: typeof b.key === 'string' && b.key.trim() ? b.key.trim() : undefined,
    passphrase: typeof b.passphrase === 'string' && b.passphrase ? b.passphrase : undefined,
    useStoredKey: !!b.useStoredKey,
  }
  if (secret.useStoredKey) {
    const cfg = await getConfig(c.env, uid)
    if (cfg?.key_mode !== 'stored') throw fail(400, 'There is no stored key; enter the recovery key or passphrase.')
  } else if (!secret.key && !secret.passphrase) throw fail(400, 'Enter the recovery key or passphrase.')
  const projects = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM projects WHERE owner_id = ? AND deleted_at IS NULL').bind(uid).first<{ n: number }>()
  const keepNames = (projects?.n ?? 0) === 0 ? 1 : 0
  let id: string
  if (typeof b.upload === 'string') {
    const r = await uploadRow(c, b.upload)
    if (r.status !== 'uploaded') throw fail(409, 'Upload the backup file first.')
    id = r.id
    await patchRestore(c.env, id, { status: 'queued', keep_names: keepNames, started_at: Date.now() })
  } else if (typeof b.manifestPath === 'string' && /^backups\/\d{4}\/\d{2}\/cloudleaf-\d{8}T\d{6}Z\.manifest\.json$/.test(b.manifestPath)) {
    if (!(await getConfig(c.env, uid))) throw fail(404, 'Backups are not set up.')
    id = newObjectId()
    await insertRestore(c.env, { id, user_id: uid, source: 'repo', source_ref: b.manifestPath, status: 'queued', upload_id: null, upload_size: null })
    await patchRestore(c.env, id, { keep_names: keepNames, state_json: JSON.stringify({ done: [], current: null, sources: [] }) })
  } else throw fail(400, 'Choose a backup to restore.')
  const res = await backupStub(c.env, uid).startRestore(uid, id, secret)
  if (!res.ok) throw fail(res.status, res.message)
  return c.json({ restore: res.restore })
})

backupApp.get(`${B}/restore/:id`, async c => {
  const r = await getRestore(c.env, c.req.param('id'))
  if (!r || r.user_id !== c.var.user.id) throw fail(404, 'Restore not found.')
  return c.json({ restore: restoreView(r) })
})
