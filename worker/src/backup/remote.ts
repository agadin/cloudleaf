/**
 * GitHub side of backups, on the git-sync client (same PAT, hooks and error mapping):
 *   backups/YYYY/MM/cloudleaf-<UTC timestamp>.clbak.part001 …   ≤ 90 MB raw blobs
 *   backups/YYYY/MM/cloudleaf-<UTC timestamp>.manifest.json      sizes + sha256 of each part and of the whole
 *   backups/README.md                                            how to decrypt
 * Blobs are uploaded with a streamed JSON body (base64 of an R2 range) so a 90 MB part never sits in memory.
 */
import { base64FromBytes, GitHubClient, GitHubError } from '../gitsync/github'
import { BACKUP_DIR } from './env'
import type { PartInfo } from './store'

export interface BackupManifest {
  format: 'clbak-manifest'
  version: 1
  app: 'Cloudleaf'
  createdAt: string
  file: string
  size: number
  sha256: string
  chunkSize: number
  keyMode: 'stored' | 'passphrase'
  keyFingerprint: string
  kdf: { alg: 'PBKDF2-HMAC-SHA256'; iterations: number } | null
  projects: number
  parts: Array<{ name: string; size: number; sha256: string }>
}

export const backupId = (t: number) => `cloudleaf-${new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`
export function backupPaths(t: number) {
  const d = new Date(t)
  const dir = `${BACKUP_DIR}/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`
  const id = backupId(t)
  return { dir, id, file: `${id}.clbak`, manifest: `${dir}/${id}.manifest.json`, part: (i: number) => `${id}.clbak.part${String(i + 1).padStart(3, '0')}` }
}

const encRepo = (s: string) => s.split('/').map(encodeURIComponent).join('/')
const te = new TextEncoder()

/** POST /git/blobs with the base64 of `length` bytes streamed from `source` (JSON body built on the fly). */
export async function createBlobStreamed(gh: GitHubClient, repo: string, source: ReadableStream<Uint8Array>, length: number): Promise<string> {
  const prefix = te.encode('{"encoding":"base64","content":"')
  const suffix = te.encode('"}')
  const b64len = 4 * Math.ceil(length / 3)
  const { readable, writable } = new FixedLengthStream(prefix.length + b64len + suffix.length)
  const pump = (async () => {
    const w = writable.getWriter()
    const r = source.getReader()
    try {
      await w.write(prefix)
      let carry = new Uint8Array(0)
      let seen = 0
      for (;;) {
        const { done, value } = await r.read()
        if (done) break
        seen += value.length
        let buf = value
        if (carry.length) {
          buf = new Uint8Array(carry.length + value.length)
          buf.set(carry)
          buf.set(value, carry.length)
        }
        const usable = buf.length - (buf.length % 3)
        if (usable) await w.write(te.encode(base64FromBytes(buf.subarray(0, usable))))
        carry = buf.slice(usable)
      }
      if (seen !== length) throw new Error(`backup part length mismatch (${seen} != ${length})`)
      if (carry.length) await w.write(te.encode(base64FromBytes(carry)))
      await w.write(suffix)
      await w.close()
    } catch (e) {
      await w.abort(e).catch(() => {})
      await r.cancel().catch(() => {})
      throw e
    }
  })()
  let res: Response
  try {
    res = await gh.requestRaw('POST', `/repos/${encRepo(repo)}/git/blobs`, { body: readable, headers: { 'Content-Type': 'application/json' } })
  } catch (e) {
    pump.catch(() => {})
    throw e
  }
  await pump
  const data = (await res.json()) as { sha: string }
  return data.sha
}

/** Raw bytes of a blob (streamed). */
export async function downloadBlob(gh: GitHubClient, repo: string, sha: string): Promise<ReadableStream<Uint8Array>> {
  const res = await gh.requestRaw('GET', `/repos/${encRepo(repo)}/git/blobs/${sha}`, { headers: { Accept: 'application/vnd.github.raw+json' } })
  if (!res.body) throw new GitHubError('other', res.status, 'empty blob response')
  return res.body
}

export async function downloadBlobText(gh: GitHubClient, repo: string, sha: string): Promise<string> {
  const res = await gh.requestRaw('GET', `/repos/${encRepo(repo)}/git/blobs/${sha}`, { headers: { Accept: 'application/vnd.github.raw+json' } })
  return res.text()
}

interface Head {
  head: string | null
  tree: string | null
}

async function resolveHead(gh: GitHubClient, repo: string, branch: string): Promise<Head> {
  let head: string | null
  try {
    head = await gh.getBranchHead(repo, branch)
  } catch (e) {
    if (!(e instanceof GitHubError && e.kind === 'empty-repo')) throw e
    await gh.initEmptyRepo(repo, branch, `# ${repo.split('/')[1]}\n\nEncrypted Cloudleaf backups.\n`)
    head = await gh.getBranchHead(repo, branch)
  }
  return { head, tree: head ? await gh.getCommitTree(repo, head) : null }
}

/** All blob paths under backups/ (relative to the repo root) at `tree`. */
async function backupFiles(gh: GitHubClient, repo: string, tree: string | null): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!tree) return out
  const { entries } = await gh.getTree(repo, tree, false)
  const dir = entries.find(e => e.path === BACKUP_DIR && e.type === 'tree')
  if (!dir) return out
  for (const [p, sha] of await gh.listBlobs(repo, dir.sha)) out.set(`${BACKUP_DIR}/${p}`, sha)
  return out
}

/** Group backup files by backup id ("cloudleaf-<ts>"), newest first. */
export function groupBackups(files: Map<string, string>) {
  const groups = new Map<string, { id: string; manifest: string | null; files: string[] }>()
  for (const p of files.keys()) {
    const m = /\/(cloudleaf-\d{8}T\d{6}Z)\.(manifest\.json|clbak\.part\d{3,})$/.exec(p)
    if (!m) continue
    const g = groups.get(m[1]) ?? { id: m[1], manifest: null, files: [] }
    g.files.push(p)
    if (m[2] === 'manifest.json') g.manifest = p
    groups.set(m[1], g)
  }
  return [...groups.values()].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
}

export const README = `# Cloudleaf encrypted backups

Each backup is an encrypted archive of all Cloudleaf projects:

- \`YYYY/MM/cloudleaf-<time>.clbak.part001\`, \`part002\`, … — the encrypted archive split into parts of at most 90 MB
- \`YYYY/MM/cloudleaf-<time>.manifest.json\` — sizes and SHA-256 of every part and of the whole archive (no project data)

The archive is AES-256-GCM encrypted (\`.clbak\` format v1); GitHub only stores ciphertext.

## Restore

- In Cloudleaf: Settings → Backups → Restore.
- Without Cloudleaf: download a manifest and all its parts into one folder, then run
  \`node clbak-decrypt.mjs --key <recovery key> --out backup.zip <manifest.json>\`
  (or \`--passphrase\`), using \`tools/clbak-decrypt.mjs\` from the Cloudleaf repository (Node 18+, no dependencies).
`

/**
 * Commit a finished backup: its parts (already uploaded as blobs) + manifest, drop backups beyond `retention`
 * (they stay in git history), add the README if missing. Retries once if the branch moved.
 */
export async function commitBackup(
  gh: GitHubClient,
  repo: string,
  branch: string,
  files: Array<{ path: string; sha: string }>,
  manifest: { path: string; content: string },
  retention: number,
  message: string,
): Promise<{ commitSha: string; removed: number }> {
  for (let attempt = 0; ; attempt++) {
    const { head, tree } = await resolveHead(gh, repo, branch)
    const existing = await backupFiles(gh, repo, tree)
    const newId = /\/(cloudleaf-\d{8}T\d{6}Z)\./.exec(manifest.path)![1]
    const older = groupBackups(existing).filter(g => g.id !== newId)
    const drop = older.slice(Math.max(0, retention - 1))
    const entries: any[] = [
      ...files.map(f => ({ path: f.path, mode: '100644', type: 'blob', sha: f.sha })),
      { path: manifest.path, mode: '100644', type: 'blob', content: manifest.content },
      ...drop.flatMap(g => g.files.map(p => ({ path: p, mode: '100644', type: 'blob', sha: null }))),
    ]
    if (!existing.has(`${BACKUP_DIR}/README.md`)) entries.push({ path: `${BACKUP_DIR}/README.md`, mode: '100644', type: 'blob', content: README })
    const newTree = await gh.createTree(repo, entries, tree)
    const commit = await gh.createCommit(repo, message, newTree, head ? [head] : [])
    try {
      if (head) await gh.updateBranch(repo, branch, commit)
      else await gh.createBranch(repo, branch, commit)
      return { commitSha: commit, removed: drop.length }
    } catch (e) {
      if (attempt === 0 && e instanceof GitHubError && (e.kind === 'not-fast-forward' || e.kind === 'validation')) continue
      throw e
    }
  }
}

export interface RemoteBackupInfo {
  manifestPath: string
  createdAt: number
  size: number
  parts: number
  keyMode: 'stored' | 'passphrase'
  keyFingerprint: string
  projects: number
}

/** Backups currently in the branch tree (newest first), with their manifests (at most `limit`). */
export async function listRemoteBackups(gh: GitHubClient, repo: string, branch: string, limit = 30): Promise<RemoteBackupInfo[]> {
  let head: string | null
  try {
    head = await gh.getBranchHead(repo, branch)
  } catch (e) {
    if (e instanceof GitHubError && e.kind === 'empty-repo') return []
    throw e
  }
  if (!head) return []
  const files = await backupFiles(gh, repo, await gh.getCommitTree(repo, head))
  const out: RemoteBackupInfo[] = []
  for (const g of groupBackups(files).slice(0, limit)) {
    if (!g.manifest) continue
    try {
      const m = JSON.parse(await downloadBlobText(gh, repo, files.get(g.manifest)!)) as BackupManifest
      out.push({
        manifestPath: g.manifest,
        createdAt: Date.parse(m.createdAt),
        size: m.size,
        parts: m.parts.length,
        keyMode: m.keyMode,
        keyFingerprint: m.keyFingerprint,
        projects: m.projects,
      })
    } catch (e) {
      if (e instanceof GitHubError && e.kind !== 'not-found') throw e
    }
  }
  return out
}

/** Resolve a manifest path to its manifest + the blob shas of its parts (in order). */
export async function resolveRemoteBackup(gh: GitHubClient, repo: string, branch: string, manifestPath: string) {
  const head = await gh.getBranchHead(repo, branch)
  if (!head) throw new GitHubError('not-found', 404, 'Backup branch not found.')
  const files = await backupFiles(gh, repo, await gh.getCommitTree(repo, head))
  const msha = files.get(manifestPath)
  if (!msha) throw new GitHubError('not-found', 404, 'That backup is no longer in the repository.')
  const manifest = JSON.parse(await downloadBlobText(gh, repo, msha)) as BackupManifest
  const dir = manifestPath.slice(0, manifestPath.lastIndexOf('/'))
  const parts = manifest.parts.map(p => {
    const sha = files.get(`${dir}/${p.name}`)
    if (!sha) throw new GitHubError('not-found', 404, `Backup part ${p.name} is missing from the repository.`)
    return { ...p, gitSha: sha }
  })
  return { manifest, parts }
}

export function buildManifest(args: {
  t: number
  size: number
  sha256: string
  chunkSize: number
  keyMode: 'stored' | 'passphrase'
  keyFingerprint: string
  iterations: number | null
  projects: number
  parts: PartInfo[]
}): BackupManifest {
  const p = backupPaths(args.t)
  return {
    format: 'clbak-manifest',
    version: 1,
    app: 'Cloudleaf',
    createdAt: new Date(args.t).toISOString(),
    file: p.file,
    size: args.size,
    sha256: args.sha256,
    chunkSize: args.chunkSize,
    keyMode: args.keyMode,
    keyFingerprint: args.keyFingerprint,
    kdf: args.keyMode === 'passphrase' ? { alg: 'PBKDF2-HMAC-SHA256', iterations: args.iterations ?? 0 } : null,
    projects: args.projects,
    parts: args.parts.map(x => ({ name: x.name, size: x.size, sha256: x.sha256 })),
  }
}
