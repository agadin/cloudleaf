import { env } from 'cloudflare:test'
import type { DocState, Env, ProjectDORpc } from '../../src/contracts'
import { R2Keys } from '../../src/contracts'
import { csrfTokenFor } from '../../src/api'
import { setProjectDOFactory } from '../../src/api/do'
import { invalidateUserCache } from '../../src/api/auth'
import { setGitSyncHooks } from '../../src/gitsync/config'
import type { Limits } from '../../src/gitsync/push'
import { gitBlobHash } from '../../src/lib/hash'
import { newObjectId } from '../../src/lib/ids'
import { FakeGitHub } from './fake-github'
import { app } from './test-worker'

export const TOKEN = 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUV'
export const testEnv = env as unknown as Env

/** doc contents per project, served by the mocked ProjectDO */
export const docs = new Map<string, Map<string, DocState>>()
setProjectDOFactory((_e, projectId) => {
  const d = () => docs.get(projectId) ?? new Map<string, DocState>()
  const nope = async () => {
    throw new Error('not used by git-sync')
  }
  return {
    init: async () => {},
    getAllDocs: async () => Object.fromEntries([...d()].map(([k, v]) => [k, { lines: v.lines, version: v.version }])),
    getDoc: async (id: string) => d().get(id) ?? null,
    emitToRoom: async () => {},
    emitToDoc: async () => {},
    createDoc: nope,
    deleteDoc: nope,
    setDocLines: nope,
    acceptChanges: nope,
    rejectChanges: nope,
    deleteComment: nope,
    getRanges: async () => [],
    destroy: nope,
    historyVersion: async () => 0,
    getHistoryChanges: async () => ({ changes: [], hasMore: false }),
    recordHistoryChange: async () => 0,
    connectedCount: async () => 0,
  } as ProjectDORpc
})

export function installFake(limits: Partial<Limits> = {}) {
  const gh = new FakeGitHub(TOKEN)
  const sleeps: number[] = []
  const clock = { offset: 0, advance: (ms: number) => void (clock.offset += ms) }
  setGitSyncHooks({
    fetch: gh.fetch,
    limits,
    sleep: async ms => void sleeps.push(ms),
    now: () => Date.now() + clock.offset,
  })
  return { gh, sleeps, clock }
}

let userId: string | null = null
let csrf: string | null = null

export async function currentUserId(): Promise<string> {
  if (userId) return userId
  invalidateUserCache()
  const res = await app.request('/user/github-sync/token', {}, testEnv)
  if (res.status !== 200) throw new Error(`auth failed ${res.status}`)
  const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind('dev@example.com').first<{ id: string }>()
  userId = row!.id
  csrf = await csrfTokenFor(testEnv, userId)
  return userId
}

export async function req(method: string, path: string, body?: unknown) {
  await currentUserId()
  const headers: Record<string, string> = {}
  if (method !== 'GET') headers['X-Csrf-Token'] = csrf!
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  return app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, testEnv)
}

export async function json<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await req(method, path, body)
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text}`)
  return JSON.parse(text) as T
}

// ---------- project fixtures ----------
const HOUR = 3_600_000

export class TestProject {
  rootId = newObjectId()
  folders = new Map<string, string>() // path -> id
  entities = new Map<string, { id: string; type: 'doc' | 'file' }>() // path -> entity
  constructor(public id: string, public name: string) {}

  static async create(name: string, ownerId: string, createdAgo = 10 * HOUR) {
    const p = new TestProject(newObjectId(), name)
    const t = Date.now() - createdAgo
    await env.DB.prepare('INSERT INTO projects (id, name, owner_id, created, last_updated) VALUES (?, ?, ?, ?, ?)').bind(p.id, name, ownerId, t, t).run()
    await env.DB.prepare("INSERT INTO entities (id, project_id, type, name, parent_id, created) VALUES (?, ?, 'folder', 'rootFolder', NULL, ?)").bind(p.rootId, p.id, t).run()
    docs.set(p.id, new Map())
    return p
  }

  private async folder(path: string): Promise<string> {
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

  async touch(ago = 5 * HOUR) {
    await env.DB.prepare('UPDATE projects SET last_updated = ?, version = version + 1 WHERE id = ?').bind(Date.now() - ago, this.id).run()
  }

  async doc(path: string, text: string) {
    const e = this.entities.get(path)
    if (e) {
      const d = docs.get(this.id)!.get(e.id)!
      docs.get(this.id)!.set(e.id, { ...d, lines: text.split('\n'), version: d.version + 1 })
      return
    }
    const parts = path.split('/')
    const parent = await this.folder(parts.slice(0, -1).join('/'))
    const id = newObjectId()
    await env.DB.prepare("INSERT INTO entities (id, project_id, type, name, parent_id, created) VALUES (?, ?, 'doc', ?, ?, ?)").bind(id, this.id, parts.at(-1), parent, Date.now()).run()
    docs.get(this.id)!.set(id, { lines: text.split('\n'), version: 0, ranges: {} })
    this.entities.set(path, { id, type: 'doc' })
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
    this.entities.set(path, { id, type: 'file' })
    return hash
  }

  async remove(path: string) {
    const e = this.entities.get(path)!
    await env.DB.prepare('UPDATE entities SET deleted = 1 WHERE id = ?').bind(e.id).run()
    if (e.type === 'doc') docs.get(this.id)!.delete(e.id)
    this.entities.delete(path)
  }
}

/** deterministic pseudo-binary content (not valid UTF-8) */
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
