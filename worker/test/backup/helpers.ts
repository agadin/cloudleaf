import { env, runDurableObjectAlarm } from 'cloudflare:test'
import type { DocState, Env, ProjectDORpc } from '../../src/contracts'
import { R2Keys } from '../../src/contracts'
import { csrfTokenFor } from '../../src/api'
import { setProjectDOFactory } from '../../src/api/do'
import { invalidateUserCache } from '../../src/api/auth'
import { setGitSyncHooks } from '../../src/gitsync/config'
import { setBackupHooks, type BackupKnobs } from '../../src/backup/config'
import { backupStub } from '../../src/backup/do'
import { gitBlobHash } from '../../src/lib/hash'
import { newObjectId } from '../../src/lib/ids'
import { FakeGitHub } from '../gitsync/fake-github'
import { app } from './test-worker'

export const TOKEN = 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUV'
export const testEnv = env as unknown as Env

// ---------- in-memory ProjectDO (docs + history change count) ----------
export const docs = new Map<string, Map<string, DocState>>()
export const historyChanges = new Map<string, number>()
setProjectDOFactory((_e, projectId) => {
  const d = () => {
    let m = docs.get(projectId)
    if (!m) docs.set(projectId, (m = new Map()))
    return m
  }
  const bump = () => historyChanges.set(projectId, (historyChanges.get(projectId) ?? 0) + 1)
  const nope = async () => {
    throw new Error('not used by backups')
  }
  return {
    init: async () => {},
    getAllDocs: async () => Object.fromEntries([...d()].map(([k, v]) => [k, { lines: v.lines, version: v.version }])),
    getDoc: async (id: string) => d().get(id) ?? null,
    emitToRoom: async () => {},
    emitToDoc: async () => {},
    createDoc: async (id: string, lines: string[]) => {
      d().set(id, { lines, version: 0, ranges: {} })
      bump()
    },
    deleteDoc: nope,
    setDocLines: nope,
    acceptChanges: nope,
    rejectChanges: nope,
    deleteComment: nope,
    getRanges: async () => [],
    destroy: nope,
    historyVersion: async () => historyChanges.get(projectId) ?? 0,
    getHistoryChanges: async (since: number) => {
      const n = historyChanges.get(projectId) ?? 0
      const changes = []
      for (let v = since + 1; v <= n; v++) changes.push({ version: v, docId: null, docVersion: null, ts: 0, userId: null, change: { operations: [] } as any })
      return { changes, hasMore: false }
    },
    recordHistoryChange: async () => {
      bump()
      return historyChanges.get(projectId)!
    },
    connectedCount: async () => 0,
  } as unknown as ProjectDORpc
})

// ---------- GitHub double + raw blob downloads ----------
export class BackupFakeGitHub extends FakeGitHub {
  constructor(token: string) {
    super(token)
    const base = this.fetch
    this.fetch = async (input, init) => {
      const req = new Request(input, init)
      const url = new URL(req.url)
      const m = /^\/repos\/([^/]+\/[^/]+)\/git\/blobs\/([0-9a-f]{40})$/.exec(url.pathname)
      if (req.method === 'GET' && m) {
        if (req.headers.get('authorization') !== `Bearer ${TOKEN}`) return new Response('{"message":"Bad credentials"}', { status: 401 })
        const fi = this.failures.findIndex(f => f.match('GET', url.pathname))
        if (fi >= 0) {
          const f = this.failures[fi]
          if (--f.times <= 0) this.failures.splice(fi, 1)
          return new Response(JSON.stringify({ message: f.message }), { status: f.status, headers: f.headers })
        }
        const b = this.blobs.get(m[2])
        this.log.push({ method: 'GET', path: url.pathname, body: null, status: b ? 200 : 404 })
        if (!b) return new Response('{"message":"Not Found"}', { status: 404 })
        if (/raw/.test(req.headers.get('accept') ?? '')) return new Response(b)
        return Response.json({ sha: m[2], encoding: 'base64', content: btoa(String.fromCharCode(...b)) })
      }
      return base(req)
    }
  }
}

export function install(knobs: Partial<BackupKnobs> = {}) {
  const gh = new BackupFakeGitHub(TOKEN)
  const clock = { offset: 0, advance: (ms: number) => void (clock.offset += ms) }
  const nowFn = () => Date.now() + clock.offset
  setGitSyncHooks({ fetch: gh.fetch, sleep: async () => {}, now: nowFn })
  setBackupHooks({ chunkSize: 4096, githubPart: 40_000, stagingPart: 5 * 1024 * 1024, kickDelayMs: 3_600_000, now: nowFn, ...knobs })
  return { gh, clock }
}

// ---------- HTTP ----------
let userId: string | null = null
let csrf: string | null = null

export async function currentUserId(): Promise<string> {
  if (userId) return userId
  invalidateUserCache()
  const res = await app.request('/api/cloudleaf/backup/status', {}, testEnv)
  if (res.status !== 200) throw new Error(`auth failed ${res.status} ${await res.text()}`)
  const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind('dev@example.com').first<{ id: string }>()
  userId = row!.id
  csrf = await csrfTokenFor(testEnv, userId)
  return userId
}

export async function req(method: string, path: string, body?: unknown, raw?: BodyInit) {
  await currentUserId()
  const headers: Record<string, string> = {}
  if (method !== 'GET') headers['X-Csrf-Token'] = csrf!
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  return app.request(path, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) }, testEnv)
}

export async function json<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await req(method, path, body)
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text}`)
  return JSON.parse(text) as T
}

export const B = '/api/cloudleaf/backup'

export async function linkToken() {
  await json('POST', '/user/github-sync/token', { token: TOKEN })
}

/** Run the user's BackupDO alarm until no job is active (max n rounds). Returns the number of alarm runs. */
export async function drainAlarms(max = 50): Promise<number> {
  const uid = await currentUserId()
  const stub = backupStub(testEnv, uid)
  let n = 0
  for (; n < max; n++) {
    const active =
      (await env.DB.prepare("SELECT 1 FROM backup_runs WHERE user_id = ? AND status NOT IN ('ok', 'error')").bind(uid).first()) ||
      (await env.DB.prepare("SELECT 1 FROM backup_restores WHERE user_id = ? AND status IN ('queued', 'fetching', 'decrypting', 'importing')").bind(uid).first())
    if (!active) break
    const ran = await runDurableObjectAlarm(stub)
    if (!ran) throw new Error('job active but no alarm set')
    if (n === max - 1) throw new Error('jobs did not finish')
  }
  return n
}

// ---------- project fixtures ----------
export class TestProject {
  rootId = newObjectId()
  folders = new Map<string, string>()
  constructor(public id: string, public name: string) {}

  static async create(name: string, ownerId: string) {
    const p = new TestProject(newObjectId(), name)
    const t = Date.now() - 3_600_000
    await env.DB.prepare("INSERT INTO projects (id, name, owner_id, created, last_updated, compiler, description) VALUES (?, ?, ?, ?, ?, 'xelatex', 'desc')").bind(p.id, name, ownerId, t, t).run()
    await env.DB.prepare("INSERT INTO entities (id, project_id, type, name, parent_id, created) VALUES (?, ?, 'folder', 'rootFolder', NULL, ?)").bind(p.rootId, p.id, t).run()
    docs.set(p.id, new Map())
    return p
  }

  async folder(path: string): Promise<string> {
    if (!path) return this.rootId
    const existing = this.folders.get(path)
    if (existing) return existing
    const parts = path.split('/')
    const parent = await this.folder(parts.slice(0, -1).join('/'))
    const id = newObjectId()
    await env.DB.prepare("INSERT INTO entities (id, project_id, type, name, parent_id, created) VALUES (?, ?, 'folder', ?, ?, ?)").bind(id, this.id, parts.at(-1), parent, Date.now()).run()
    this.folders.set(path, id)
    return id
  }

  async doc(path: string, text: string) {
    const parts = path.split('/')
    const parent = await this.folder(parts.slice(0, -1).join('/'))
    const id = newObjectId()
    await env.DB.prepare("INSERT INTO entities (id, project_id, type, name, parent_id, created) VALUES (?, ?, 'doc', ?, ?, ?)").bind(id, this.id, parts.at(-1), parent, Date.now()).run()
    docs.get(this.id)!.set(id, { lines: text.split('\n'), version: 3, ranges: {} })
    return id
  }

  async file(path: string, bytes: Uint8Array) {
    const hash = await gitBlobHash(bytes)
    await env.BLOBS.put(R2Keys.blob(hash), bytes)
    const parts = path.split('/')
    const parent = await this.folder(parts.slice(0, -1).join('/'))
    const id = newObjectId()
    await env.DB.prepare("INSERT INTO entities (id, project_id, type, name, parent_id, hash, size, created) VALUES (?, ?, 'file', ?, ?, ?, ?, ?)")
      .bind(id, this.id, parts.at(-1), parent, hash, bytes.byteLength, Date.now())
      .run()
    return hash
  }

  async setRoot(docId: string) {
    await env.DB.prepare('UPDATE projects SET root_doc_id = ? WHERE id = ?').bind(docId, this.id).run()
  }
}

/** deterministic pseudo-random bytes */
export function binary(seed: number, size = 300): Uint8Array {
  const out = new Uint8Array(size)
  let x = seed * 2654435761
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) >>> 0
    out[i] = (x >>> 16) & 0xff
  }
  out[0] = 0x89
  out[1] = 0xff
  return out
}

/** Snapshot of a project's content: path -> doc text or "blob:<hash>", plus folders. */
export async function projectContent(projectId: string): Promise<Record<string, string>> {
  const rows = (await env.DB.prepare('SELECT * FROM entities WHERE project_id = ? AND deleted = 0').bind(projectId).all<any>()).results
  const byId = new Map(rows.map(r => [r.id, r]))
  const path = (r: any): string => {
    const parts: string[] = []
    let cur = r
    while (cur && cur.parent_id) {
      parts.unshift(cur.name)
      cur = byId.get(cur.parent_id)
    }
    return parts.join('/')
  }
  const out: Record<string, string> = {}
  for (const r of rows) {
    if (!r.parent_id) continue
    if (r.type === 'folder') out[path(r) + '/'] = 'folder'
    else if (r.type === 'doc') out[path(r)] = docs.get(projectId)?.get(r.id)?.lines.join('\n') ?? '<missing>'
    else out[path(r)] = `blob:${r.hash}:${r.size}`
  }
  return Object.fromEntries(Object.entries(out).sort())
}
