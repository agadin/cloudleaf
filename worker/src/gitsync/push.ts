/**
 * One-way push engine (Cloudleaf → GitHub). Stateless: every run re-plans from the current snapshot and
 * the remote tree, so a run interrupted by budget/rate limits simply continues on the next alarm.
 *
 *   plan    = diff(local blob shas, remote blob shas)      (git blob sha == Cloudleaf blob hash)
 *   upload  = binaries whose sha GitHub doesn't have yet    (bounded per run; recorded in `BlobCache`)
 *   tree    = createTree(base_tree = head tree) with text inlined, chained in chunks
 *   commit  = createCommit(parents=[head]) → fast-forward ref (retry once on a race)
 */
import type { Env } from '../contracts'
import { gitBlobHash } from '../lib/hash'
import { base64FromBytes, GitHubClient, GitHubError, type NewTreeEntry } from './github'
import { treeSha, treeShas } from './gittree'
import { readBlob, type LocalFile, type ProjectSnapshot } from './snapshot'

export const CLOUDLEAF_VERSION = '1.0.0'

export interface Limits {
  /** GitHub requests per invocation (Workers subrequest limit is per invocation; leave headroom for R2/D1/DO). */
  maxRequests: number
  /** content-creating requests per invocation (GitHub secondary limit: ~80/min) */
  maxWrites: number
  /** delay before continuing a batched push, seconds */
  continueDelaySec: number
  /** text above this is uploaded as a blob instead of inlined in createTree */
  inlineTextMaxBytes: number
  /** createTree request chunking */
  treeChunkBytes: number
  treeChunkEntries: number
  /** files above this are not pushed (Worker memory / GitHub 100 MB limit) */
  maxBlobBytes: number
}

export const DEFAULT_LIMITS: Limits = {
  maxRequests: 400,
  maxWrites: 70,
  continueDelaySec: 65,
  inlineTextMaxBytes: 512 * 1024,
  treeChunkBytes: 3 * 1024 * 1024,
  treeChunkEntries: 400,
  maxBlobBytes: 15 * 1024 * 1024, // base64 + JSON copies must fit the 128 MB isolate
}

/** Shared across all pushes in one DO invocation. */
export class Budget {
  requests = 0
  writes = 0
  constructor(public limits: Limits) {}
  count = (_m: string, _p: string, contentCreating: boolean) => {
    this.requests++
    if (contentCreating) this.writes++
  }
  get requestsLeft() {
    return this.limits.maxRequests - this.requests
  }
  get writesLeft() {
    return this.limits.maxWrites - this.writes
  }
}

/** Blobs uploaded by earlier (interrupted) runs. */
export interface BlobCache {
  has(repo: string, sha: string): boolean
  add(repo: string, sha: string): void
}

export interface Target {
  repo: string
  branch: string
}

/** A file to write, keyed by its full repo path. */
export interface Upsert extends LocalFile {
  repoPath: string
}

export interface Plan {
  upserts: Upsert[]
  deletes: string[]
  /** blob shas known to exist in the remote repo */
  remoteShas: Set<string>
}

export type Outcome =
  | { kind: 'noop'; commitSha: string | null; treeSha: string | null }
  | { kind: 'pushed'; commitSha: string; treeSha: string; upserts: number; deletes: number; uploaded: number; skipped: string[] }
  | { kind: 'continue'; uploaded: number; remaining: number; retryAfterSec: number }

export class OutOfBudget extends Error {
  constructor(public retryAfterSec: number) {
    super('subrequest budget exhausted')
  }
}

export interface RemoteHead {
  head: string | null
  tree: string | null
}

/** Resolves the branch head; initialises an empty repository (git data API needs one commit). */
export async function resolveHead(gh: GitHubClient, t: Target): Promise<RemoteHead> {
  let head: string | null
  try {
    head = await gh.getBranchHead(t.repo, t.branch)
  } catch (e) {
    if (!(e instanceof GitHubError && e.kind === 'empty-repo')) throw e
    await gh.initEmptyRepo(t.repo, t.branch, `# ${t.repo.split('/')[1]}\n\nPushed from Cloudleaf.\n`)
    head = await gh.getBranchHead(t.repo, t.branch)
  }
  if (!head) return { head: null, tree: null }
  return { head, tree: await gh.getCommitTree(t.repo, head) }
}

// ---------- planning ----------

/** Project repo: the project is mirrored at the repo root. Remote-only files we never pushed (README, LICENSE, CI) are kept. */
export async function planProject(gh: GitHubClient, t: Target, remote: RemoteHead, snap: ProjectSnapshot, manifest: Map<string, string>): Promise<Plan> {
  const remoteBlobs = remote.tree ? await gh.listBlobs(t.repo, remote.tree) : new Map<string, string>()
  const upserts: Upsert[] = []
  for (const f of snap.files.values()) if (remoteBlobs.get(f.path) !== f.sha) upserts.push({ ...f, repoPath: f.path })
  const deletes = [...manifest.keys()].filter(p => !snap.files.has(p) && remoteBlobs.has(p))
  return { upserts, deletes, remoteShas: new Set(remoteBlobs.values()) }
}

export interface BackupProject {
  id: string
  name: string
  slug: string
  /** cached sub-tree sha if the project provably didn't change since it was computed */
  cachedTreeSha: string | null
  load: () => Promise<ProjectSnapshot>
}

export const BACKUP_ROOT = 'projects'
export const BACKUP_INDEX = 'cloudleaf-backup.json'

/**
 * Backup repo: `projects/<slug>/…` per project + `cloudleaf-backup.json`. Everything under `projects/` is owned by
 * Cloudleaf (dirs of deleted projects are removed). Sub-trees whose sha matches the remote are skipped without
 * loading or listing them.
 */
export async function planBackup(
  gh: GitHubClient,
  t: Target,
  remote: RemoteHead,
  projects: BackupProject[],
  onTreeSha: (projectId: string, sha: string) => void,
): Promise<Plan> {
  const remoteSubtrees = new Map<string, string>()
  const strayFiles: string[] = []
  let remoteIndexSha: string | null = null
  if (remote.tree) {
    const { entries: root } = await gh.getTree(t.repo, remote.tree, false)
    remoteIndexSha = root.find(e => e.path === BACKUP_INDEX && e.type === 'blob')?.sha ?? null
    const pt = root.find(e => e.path === BACKUP_ROOT && e.type === 'tree')
    if (pt) {
      const { entries } = await gh.getTree(t.repo, pt.sha, false)
      for (const e of entries) {
        if (e.type === 'tree') remoteSubtrees.set(e.path, e.sha)
        else if (e.type === 'blob') strayFiles.push(e.path) // files directly under projects/ are ours to remove
      }
    }
  }
  const upserts: Upsert[] = []
  const deletes: string[] = []
  const remoteShas = new Set<string>()
  const ours = new Set<string>()

  for (const p of projects) {
    ours.add(p.slug)
    const remoteSub = remoteSubtrees.get(p.slug) ?? null
    if (p.cachedTreeSha && remoteSub === p.cachedTreeSha) continue
    const snap = await p.load()
    const local = await treeSha([...snap.files.values()].map(f => [f.path, f.sha] as [string, string]))
    onTreeSha(p.id, local)
    if (remoteSub === local) continue
    const remoteFiles = remoteSub ? await gh.listBlobs(t.repo, remoteSub) : new Map<string, string>()
    for (const s of remoteFiles.values()) remoteShas.add(s)
    const base = `${BACKUP_ROOT}/${p.slug}/`
    for (const f of snap.files.values()) if (remoteFiles.get(f.path) !== f.sha) upserts.push({ ...f, repoPath: base + f.path })
    for (const path of remoteFiles.keys()) if (!snap.files.has(path)) deletes.push(base + path)
  }
  for (const f of strayFiles) deletes.push(`${BACKUP_ROOT}/${f}`)
  for (const [slug, sha] of remoteSubtrees) {
    if (ours.has(slug)) continue
    const files = await gh.listBlobs(t.repo, sha)
    for (const path of files.keys()) deletes.push(`${BACKUP_ROOT}/${slug}/${path}`)
  }

  const index = JSON.stringify(
    { generator: 'Cloudleaf', layout: `${BACKUP_ROOT}/<slug>/`, projects: [...projects].sort((a, b) => a.slug.localeCompare(b.slug)).map(p => ({ id: p.id, name: p.name, slug: p.slug })) },
    null,
    2,
  ) + '\n'
  const indexBytes = new TextEncoder().encode(index)
  const indexSha = await gitBlobHash(indexBytes)
  if (indexSha !== remoteIndexSha) upserts.push({ path: BACKUP_INDEX, repoPath: BACKUP_INDEX, sha: indexSha, text: index, size: indexBytes.byteLength })
  return { upserts, deletes, remoteShas }
}

// ---------- execution ----------

export async function executePlan(
  env: Env,
  gh: GitHubClient,
  t: Target,
  remote: RemoteHead,
  plan: Plan,
  message: string,
  budget: Budget,
  blobs: BlobCache,
): Promise<Outcome> {
  const L = budget.limits
  if (plan.upserts.length === 0 && plan.deletes.length === 0) return { kind: 'noop', commitSha: remote.head, treeSha: remote.tree }

  const skipped: string[] = []
  const toUpload: Upsert[] = []
  const entries: Array<{ entry: NewTreeEntry; bytes: number }> = []
  const seen = new Set<string>()
  for (const f of plan.upserts) {
    if (f.size > L.maxBlobBytes) {
      skipped.push(f.repoPath)
      continue
    }
    const inline = f.text !== undefined && f.size <= L.inlineTextMaxBytes
    if (inline) entries.push({ entry: { path: f.repoPath, mode: '100644', type: 'blob', content: f.text! }, bytes: f.size })
    else {
      if (!plan.remoteShas.has(f.sha) && !blobs.has(t.repo, f.sha) && !seen.has(f.sha)) {
        seen.add(f.sha)
        toUpload.push(f)
      }
      entries.push({ entry: { path: f.repoPath, mode: '100644', type: 'blob', sha: f.sha }, bytes: 0 })
    }
  }
  for (const p of plan.deletes) entries.push({ entry: { path: p, mode: '100644', type: 'blob', sha: null }, bytes: 0 })

  const chunks = chunkEntries(entries, L)
  // requests still needed after uploads: trees + commit + ref (+1 retry slack)
  const finishWrites = chunks.length + 2
  let uploaded = 0
  for (const f of toUpload) {
    if (budget.writesLeft - 1 < finishWrites || budget.requestsLeft - 1 < finishWrites + 1) {
      return { kind: 'continue', uploaded, remaining: toUpload.length - uploaded, retryAfterSec: L.continueDelaySec }
    }
    const bytes = f.text !== undefined ? new TextEncoder().encode(f.text) : await readBlob(env, f.sha)
    const sha = await gh.createBlob(t.repo, base64FromBytes(bytes))
    if (sha !== f.sha) throw new Error(`GitHub blob sha mismatch for ${f.repoPath}`)
    blobs.add(t.repo, sha)
    uploaded++
  }
  if (budget.writesLeft < finishWrites || budget.requestsLeft < finishWrites) throw new OutOfBudget(L.continueDelaySec)

  let tree = remote.tree
  for (const c of chunks) tree = await gh.createTree(t.repo, c, tree)
  const commit = await gh.createCommit(t.repo, message, tree!, remote.head ? [remote.head] : [])
  if (remote.head) await gh.updateBranch(t.repo, t.branch, commit, false)
  else await gh.createBranch(t.repo, t.branch, commit)
  return { kind: 'pushed', commitSha: commit, treeSha: tree!, upserts: plan.upserts.length - skipped.length, deletes: plan.deletes.length, uploaded, skipped }
}

function chunkEntries(entries: Array<{ entry: NewTreeEntry; bytes: number }>, L: Limits): NewTreeEntry[][] {
  const out: NewTreeEntry[][] = []
  let cur: NewTreeEntry[] = []
  let bytes = 0
  for (const e of entries) {
    if (cur.length && (cur.length >= L.treeChunkEntries || bytes + e.bytes > L.treeChunkBytes)) {
      out.push(cur)
      cur = []
      bytes = 0
    }
    cur.push(e.entry)
    bytes += e.bytes
  }
  if (cur.length) out.push(cur)
  return out
}

/** Local git tree sha of a project snapshot (for the fast no-op path). */
export const snapshotTreeSha = (snap: ProjectSnapshot) => treeSha([...snap.files.values()].map(f => [f.path, f.sha] as [string, string]))
export { treeShas }

export function commitMessage(subject: string | undefined, fallback: string, extra: string[] = [], now = Date.now()): string {
  const s = (subject ?? '').trim().slice(0, 500) || fallback
  return [s, '', `Pushed by Cloudleaf ${CLOUDLEAF_VERSION} at ${new Date(now).toISOString()}`, ...extra].join('\n')
}
