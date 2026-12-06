/**
 * GitSyncDO — one per user (`user:<userId>`). Serialises every push of that user (project repos + backup repo),
 * which also keeps us within GitHub's per-token secondary rate limits. Alarms drive schedules (off/hourly/daily)
 * and continue big exports that were split across invocations (Workers subrequest limits) or deferred by
 * GitHub rate limits (Retry-After).
 *
 * DO SQLite holds only push bookkeeping: manifests (paths we pushed per project), blobs uploaded by interrupted
 * runs, backup sub-tree cache, pending continuations. Status shown in the UI lives in D1 (gitsync_links/_backups).
 */
import { DurableObject } from 'cloudflare:workers'
import type { Env } from '../contracts'
import { getProject } from '../api/project-store'
import { githubClient, limits, now } from './config'
import { GitHubError } from './github'
import {
  Budget,
  OutOfBudget,
  commitMessage,
  executePlan,
  planBackup,
  planProject,
  resolveHead,
  snapshotTreeSha,
  type BackupProject,
  type BlobCache,
  type Outcome,
} from './push'
import { assignSlugs, projectSnapshot, SnapshotError } from './snapshot'
import {
  deleteLink,
  getBackup,
  getLink,
  linksForUser,
  loadToken,
  nextRun,
  nextScheduledAt,
  ownedProjects,
  patchBackup,
  patchLink,
  type PushStatus,
} from './store'

export type Trigger = 'manual' | 'schedule' | 'link' | 'continue'

export interface PushResult {
  status: PushStatus
  noop?: boolean
  commitSha?: string | null
  message?: string
  retryAt?: number
  uploaded?: number
  remaining?: number
}

const BACKUP_SCOPE = 'backup'
const projectScope = (id: string) => `p:${id}`
/** a project's cached sub-tree sha is trusted only if it was computed this long after its last touch */
const CACHE_SAFETY_MS = 120_000

export const gitsyncStub = (env: Env, userId: string) => env.GITSYNC_DO.getByName(`user:${userId}`)

export class GitSyncDO extends DurableObject<Env> {
  private sql: SqlStorage
  private chain: Promise<unknown> = Promise.resolve()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS manifest (scope TEXT NOT NULL, path TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY (scope, path));
      CREATE TABLE IF NOT EXISTS uploaded (repo TEXT NOT NULL, sha TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (repo, sha));
      CREATE TABLE IF NOT EXISTS bk_cache (project_id TEXT PRIMARY KEY, slug TEXT NOT NULL, taken_at INTEGER NOT NULL, last_updated INTEGER NOT NULL, version INTEGER NOT NULL, tree_sha TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending (scope TEXT PRIMARY KEY, due_at INTEGER NOT NULL, message TEXT, trigger TEXT NOT NULL);
    `)
  }

  // ---------- RPC ----------

  async pushProject(userId: string, projectId: string, opts: { message?: string; trigger?: Trigger } = {}): Promise<PushResult> {
    this.setUser(userId)
    return this.serial(async () => {
      const r = await this.runProject(userId, projectId, opts.trigger ?? 'manual', opts.message, new Budget(limits()))
      await this.rearm(userId)
      return r
    })
  }

  async pushBackup(userId: string, opts: { message?: string; trigger?: Trigger } = {}): Promise<PushResult> {
    this.setUser(userId)
    return this.serial(async () => {
      const r = await this.runBackup(userId, opts.trigger ?? 'manual', opts.message, new Budget(limits()))
      await this.rearm(userId)
      return r
    })
  }

  /** Recompute the alarm after schedule/link changes. */
  async reschedule(userId: string): Promise<number | null> {
    this.setUser(userId)
    return this.serial(() => this.rearm(userId))
  }

  /** Forget push bookkeeping for an unlinked project (or the backup when projectId is null). */
  async forget(userId: string, projectId: string | null): Promise<void> {
    this.setUser(userId)
    await this.serial(async () => {
      if (projectId) {
        this.sql.exec('DELETE FROM manifest WHERE scope = ?', projectId)
        this.sql.exec('DELETE FROM pending WHERE scope = ?', projectScope(projectId))
      } else {
        this.sql.exec('DELETE FROM pending WHERE scope = ?', BACKUP_SCOPE)
        this.sql.exec('DELETE FROM bk_cache')
        this.sql.exec("DELETE FROM kv WHERE k = 'bk_sig'")
      }
      await this.rearm(userId)
    })
  }

  /** For tests / diagnostics. */
  async debugState() {
    return {
      pending: this.sql.exec('SELECT * FROM pending').toArray(),
      uploaded: this.sql.exec('SELECT COUNT(*) AS n FROM uploaded').one().n as number,
      alarm: await this.ctx.storage.getAlarm(),
    }
  }

  async alarm(): Promise<void> {
    const userId = this.getUser()
    if (!userId) return
    await this.serial(async () => {
      const budget = new Budget(limits())
      const t = now()
      const due = this.sql.exec<{ scope: string; message: string | null; trigger: string }>('SELECT scope, message, trigger FROM pending WHERE due_at <= ? ORDER BY due_at', t).toArray()
      const ran = new Set<string>()
      for (const p of due) {
        if (this.exhausted(budget)) break
        ran.add(p.scope)
        if (p.scope === BACKUP_SCOPE) await this.runBackup(userId, 'continue', p.message ?? undefined, budget)
        else await this.runProject(userId, p.scope.slice(2), 'continue', p.message ?? undefined, budget)
      }
      // schedules
      for (const l of await linksForUser(this.env, userId)) {
        if (l.schedule === 'off' || l.next_run_at == null || l.next_run_at > t) continue
        if (this.exhausted(budget)) break
        await patchLink(this.env, l.project_id, { next_run_at: nextRun(l.schedule, t) })
        if (ran.has(projectScope(l.project_id))) continue
        await this.runProject(userId, l.project_id, 'schedule', undefined, budget)
      }
      const b = await getBackup(this.env, userId)
      if (b && b.schedule !== 'off' && b.next_run_at != null && b.next_run_at <= t && !this.exhausted(budget)) {
        await patchBackup(this.env, userId, { next_run_at: nextRun(b.schedule, t) })
        if (!ran.has(BACKUP_SCOPE)) await this.runBackup(userId, 'schedule', undefined, budget)
      }
      this.sql.exec('DELETE FROM uploaded WHERE at < ?', t - 30 * 86_400_000)
      await this.rearm(userId)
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
  private getUser(): string | null {
    return this.kv('user')
  }
  private kv(k: string): string | null {
    return (this.sql.exec<{ v: string }>('SELECT v FROM kv WHERE k = ?', k).toArray()[0]?.v as string | undefined) ?? null
  }
  private setKv(k: string, v: string) {
    this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v)
  }

  private exhausted(b: Budget) {
    return b.requestsLeft < 15 || b.writesLeft < 5
  }

  private blobCache(): BlobCache {
    return {
      has: (repo, sha) => this.sql.exec('SELECT 1 FROM uploaded WHERE repo = ? AND sha = ?', repo, sha).toArray().length > 0,
      add: (repo, sha) => void this.sql.exec('INSERT OR REPLACE INTO uploaded (repo, sha, at) VALUES (?, ?, ?)', repo, sha, now()),
    }
  }

  private setPending(scope: string, dueAt: number, message: string | undefined, trigger: Trigger) {
    this.sql.exec(
      'INSERT INTO pending (scope, due_at, message, trigger) VALUES (?, ?, ?, ?) ON CONFLICT(scope) DO UPDATE SET due_at = excluded.due_at, message = COALESCE(excluded.message, pending.message)',
      scope,
      dueAt,
      message ?? null,
      trigger,
    )
  }
  private clearPending(scope: string) {
    this.sql.exec('DELETE FROM pending WHERE scope = ?', scope)
  }

  private async rearm(userId: string): Promise<number | null> {
    const p = this.sql.exec<{ t: number | null }>('SELECT MIN(due_at) AS t FROM pending').one().t as number | null
    const s = await nextScheduledAt(this.env, userId)
    const candidates = [p, s].filter((x): x is number => x != null)
    if (!candidates.length) {
      await this.ctx.storage.deleteAlarm()
      return null
    }
    const at = Math.max(Math.min(...candidates), now() + 1000)
    await this.ctx.storage.setAlarm(at)
    return at
  }

  /** Common result handling for both scopes. */
  private async handle(
    repo: string,
    scope: string,
    trigger: Trigger,
    message: string | undefined,
    patch: (p: Parameters<typeof patchLink>[2]) => Promise<void>,
    run: () => Promise<{ out: Outcome; onSuccess: () => void; extra?: Parameters<typeof patchLink>[2] }>,
  ): Promise<PushResult> {
    const t = now()
    await patch({ status: 'pushing', last_attempt_at: t })
    try {
      const { out, onSuccess, extra } = await run()
      if (out.kind === 'continue') {
        const retryAt = now() + out.retryAfterSec * 1000
        this.setPending(scope, retryAt, message, trigger)
        await patch({ status: 'pending', last_error: null, progress_json: JSON.stringify({ uploaded: out.uploaded, remaining: out.remaining, retryAt }) })
        return { status: 'pending', retryAt, uploaded: out.uploaded, remaining: out.remaining, message: `Uploaded ${out.uploaded} files; ${out.remaining} remaining, continuing automatically.` }
      }
      this.clearPending(scope)
      // uploaded-blob bookkeeping is only needed to resume an interrupted push
      this.sql.exec('DELETE FROM uploaded WHERE repo = ?', repo)
      onSuccess()
      const common = { status: 'ok' as const, last_error: null, progress_json: null, last_commit_sha: out.commitSha, last_tree_sha: out.treeSha, ...extra }
      if (out.kind === 'noop') {
        await patch(common)
        return { status: 'ok', noop: true, commitSha: out.commitSha, message: 'Already up to date.' }
      }
      const skippedNote = out.skipped.length ? ` Skipped (too large): ${out.skipped.slice(0, 5).join(', ')}${out.skipped.length > 5 ? '…' : ''}` : ''
      await patch({ ...common, last_pushed_at: now(), last_error: skippedNote ? skippedNote.trim() : null })
      return { status: 'ok', commitSha: out.commitSha, uploaded: out.uploaded, message: `Pushed ${out.upserts} changed and ${out.deletes} deleted files.${skippedNote}` }
    } catch (e) {
      if (e instanceof GitHubError && e.kind === 'rate-limit') {
        const retryAt = now() + (e.retryAfter ?? 60) * 1000
        this.setPending(scope, retryAt, message, trigger)
        const msg = `GitHub rate limit reached; retrying automatically at ${new Date(retryAt).toISOString()}.`
        await patch({ status: 'rate_limited', last_error: msg })
        return { status: 'rate_limited', retryAt, message: msg }
      }
      if (e instanceof OutOfBudget) {
        const retryAt = now() + e.retryAfterSec * 1000
        this.setPending(scope, retryAt, message, trigger)
        await patch({ status: 'pending', last_error: null })
        return { status: 'pending', retryAt, message: 'Push continues automatically.' }
      }
      this.clearPending(scope)
      // a tree referencing a blob GitHub doesn't have (repo re-created?) must not poison the next attempt
      if (e instanceof GitHubError && e.kind === 'validation') this.sql.exec('DELETE FROM uploaded WHERE repo = ?', repo)
      const msg = describeError(e)
      await patch({ status: 'error', last_error: msg, progress_json: null })
      return { status: 'error', message: msg }
    }
  }

  private async runProject(userId: string, projectId: string, trigger: Trigger, message: string | undefined, budget: Budget): Promise<PushResult> {
    const scope = projectScope(projectId)
    const link = await getLink(this.env, projectId)
    if (!link || link.user_id !== userId) {
      this.clearPending(scope)
      return { status: 'error', message: 'Project is not linked to a GitHub repository.' }
    }
    const project = await getProject(this.env.DB, projectId)
    if (!project) {
      // project deleted: drop the link and its bookkeeping
      this.clearPending(scope)
      this.sql.exec('DELETE FROM manifest WHERE scope = ?', projectId)
      await deleteLink(this.env, projectId)
      return { status: 'error', message: 'Project no longer exists.' }
    }
    const target = { repo: link.repo_full_name, branch: link.branch }
    return this.handle(target.repo, scope, trigger, message, p => patchLink(this.env, projectId, p), async () => {
      const token = await loadToken(this.env, userId)
      if (!token) throw new UserError('No GitHub token is linked. Add a personal access token in Account settings.')
      const gh = githubClient(token, budget)
      const snap = await projectSnapshot(this.env, projectId)
      const local = await snapshotTreeSha(snap)
      const saveManifest = () => {
        this.sql.exec('DELETE FROM manifest WHERE scope = ?', projectId)
        for (const f of snap.files.values()) this.sql.exec('INSERT INTO manifest (scope, path, sha) VALUES (?, ?, ?)', projectId, f.path, f.sha)
      }
      const msg = commitMessage(message, trigger === 'schedule' ? 'Scheduled push from Cloudleaf' : 'Update from Cloudleaf', [`Project: ${project.name}`])
      for (let attempt = 0; ; attempt++) {
        const remote = await resolveHead(gh, target)
        // fast no-op: nothing changed on either side since our last push, or the remote tree already equals ours
        if ((remote.head && remote.head === link.last_commit_sha && local === link.local_tree_sha) || (remote.tree && remote.tree === local)) {
          return { out: { kind: 'noop', commitSha: remote.head, treeSha: remote.tree }, onSuccess: saveManifest, extra: { local_tree_sha: local } }
        }
        const manifest = new Map(this.sql.exec<{ path: string; sha: string }>('SELECT path, sha FROM manifest WHERE scope = ?', projectId).toArray().map(r => [r.path, r.sha] as [string, string]))
        const plan = await planProject(gh, target, remote, snap, manifest)
        try {
          const out = await executePlan(this.env, gh, target, remote, plan, msg, budget, this.blobCache())
          return { out, onSuccess: saveManifest, extra: { local_tree_sha: local } }
        } catch (e) {
          // someone pushed between our read and the ref update: re-plan once on the new head
          if (attempt === 0 && e instanceof GitHubError && e.kind === 'not-fast-forward') continue
          throw e
        }
      }
    })
  }

  private async runBackup(userId: string, trigger: Trigger, message: string | undefined, budget: Budget): Promise<PushResult> {
    const row = await getBackup(this.env, userId)
    if (!row) {
      this.clearPending(BACKUP_SCOPE)
      return { status: 'error', message: 'No backup repository is configured.' }
    }
    const target = { repo: row.repo_full_name, branch: row.branch }
    return this.handle(target.repo, BACKUP_SCOPE, trigger, message, p => patchBackup(this.env, userId, p), async () => {
      const token = await loadToken(this.env, userId)
      if (!token) throw new UserError('No GitHub token is linked. Add a personal access token in Account settings.')
      const gh = githubClient(token, budget)
      const rows = await ownedProjects(this.env, userId)
      const slugs = assignSlugs(rows)
      const cache = new Map(
        this.sql
          .exec<{ project_id: string; slug: string; taken_at: number; last_updated: number; version: number; tree_sha: string }>('SELECT * FROM bk_cache')
          .toArray()
          .map(r => [r.project_id, r]),
      )
      const fresh: Array<{ project_id: string; slug: string; taken_at: number; last_updated: number; version: number; tree_sha: string }> = []
      const takenAt = new Map<string, number>()
      const projects: BackupProject[] = rows.map(p => {
        const c = cache.get(p.id)
        const ok = !!c && c.slug === slugs.get(p.id) && c.last_updated === p.last_updated && c.version === p.version && p.last_updated < c.taken_at - CACHE_SAFETY_MS
        return {
          id: p.id,
          name: p.name,
          slug: slugs.get(p.id)!,
          cachedTreeSha: ok ? c!.tree_sha : null,
          load: async () => {
            takenAt.set(p.id, now())
            return projectSnapshot(this.env, p.id)
          },
        }
      })
      const sig = JSON.stringify(projects.map(p => [p.id, p.slug, p.name, p.cachedTreeSha]))
      const allCached = projects.every(p => p.cachedTreeSha)
      const msg = commitMessage(message, trigger === 'schedule' ? 'Scheduled backup from Cloudleaf' : 'Backup from Cloudleaf', [`Projects: ${projects.length}`])
      for (let attempt = 0; ; attempt++) {
        const remote = await resolveHead(gh, target)
        if (allCached && remote.head && remote.head === row.last_commit_sha && this.kv('bk_sig') === sig) {
          return { out: { kind: 'noop', commitSha: remote.head, treeSha: remote.tree }, onSuccess: () => {} }
        }
        const plan = await planBackup(gh, target, remote, projects, (id, sha) => {
          const p = rows.find(r => r.id === id)!
          fresh.push({ project_id: id, slug: slugs.get(id)!, taken_at: takenAt.get(id) ?? now(), last_updated: p.last_updated, version: p.version, tree_sha: sha })
        })
        const onSuccess = () => {
          for (const f of fresh)
            this.sql.exec(
              'INSERT OR REPLACE INTO bk_cache (project_id, slug, taken_at, last_updated, version, tree_sha) VALUES (?, ?, ?, ?, ?, ?)',
              f.project_id,
              f.slug,
              f.taken_at,
              f.last_updated,
              f.version,
              f.tree_sha,
            )
          const ids = new Set(rows.map(r => r.id))
          for (const id of cache.keys()) if (!ids.has(id)) this.sql.exec('DELETE FROM bk_cache WHERE project_id = ?', id)
          // signature over the cache state *after* this push, so the next run can no-op with one request
          const after = new Map(this.sql.exec<{ project_id: string; tree_sha: string; slug: string }>('SELECT project_id, tree_sha, slug FROM bk_cache').toArray().map(r => [r.project_id, r]))
          this.setKv('bk_sig', JSON.stringify(projects.map(p => [p.id, p.slug, p.name, after.get(p.id)?.slug === p.slug ? after.get(p.id)!.tree_sha : null])))
        }
        try {
          const out = await executePlan(this.env, gh, target, remote, plan, msg, budget, this.blobCache())
          return { out, onSuccess }
        } catch (e) {
          if (attempt === 0 && e instanceof GitHubError && e.kind === 'not-fast-forward') {
            fresh.length = 0
            continue
          }
          throw e
        }
      }
    })
  }
}

class UserError extends Error {}

function describeError(e: unknown): string {
  if (e instanceof GitHubError) {
    if (e.kind === 'auth') return 'GitHub rejected the access token (expired or revoked). Paste a new token in Account settings.'
    if (e.kind === 'not-found') return 'Repository or branch not found, or the token has no access to it.'
    return e.message
  }
  if (e instanceof UserError || e instanceof SnapshotError) return e.message
  console.error('gitsync push failed', (e as Error)?.message)
  return 'Push failed: ' + ((e as Error)?.message ?? 'unknown error').slice(0, 300)
}
