/** History test helpers: HTTP through the real Worker stack (SELF), edits through a real socket.io client. */
import { env, SELF } from 'cloudflare:test'
import { csrfTokenFor } from '../../src/api'
import { decodeFromWebsockets } from '../../src/project-do/ot'
import { BlobStoreBase, Change, Chunk, type Snapshot } from '../../src/history/.editor-core/index.js'
import { TestClient } from '../project-do/helpers'

export const BASE = 'http://cloudleaf.test'
let csrf: string | null = null

export async function me(): Promise<{ id: string; email: string; first_name: string; last_name: string }> {
  const res = await SELF.fetch(`${BASE}/user/personal_info`)
  if (!res.ok) throw new Error(`personal_info ${res.status}`)
  return res.json()
}

export async function req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit = { method, headers: { ...headers } }
  if (method !== 'GET' && method !== 'HEAD') {
    csrf ??= await csrfTokenFor(env, (await me()).id)
    ;(init.headers as Record<string, string>)['X-Csrf-Token'] = csrf
  }
  if (body instanceof FormData) init.body = body
  else if (body !== undefined) {
    init.body = JSON.stringify(body)
    ;(init.headers as Record<string, string>)['Content-Type'] = 'application/json'
  }
  return SELF.fetch(`${BASE}${path}`, init)
}

export async function json<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await req(method, path, body)
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`)
  return (await res.json()) as T
}

export function uploadForm(name: string, bytes: Uint8Array | string, folderId?: string) {
  const fd = new FormData()
  fd.set('qqfile', new File([bytes], name))
  fd.set('name', name)
  if (folderId) fd.set('targetFolderId', folderId)
  return fd
}

/** POST /project/new (blank template: main.tex) → ids. */
export async function newProject(name = 'History test') {
  const { project_id } = await json('POST', '/project/new', { projectName: name })
  const entities = await tree(project_id)
  return { id: project_id as string, rootId: entities.rootId, mainId: entities.byPath.get('main.tex')!.id }
}

/** Live tree from D1: path → {id,type}. */
export async function tree(projectId: string) {
  const rows = await env.DB.prepare('SELECT id, type, name, parent_id, hash FROM entities WHERE project_id = ? AND deleted = 0 ORDER BY rowid')
    .bind(projectId)
    .all<{ id: string; type: string; name: string; parent_id: string | null; hash: string | null }>()
  const byId = new Map(rows.results.map(r => [r.id, r]))
  const pathOf = (id: string): string => {
    const r = byId.get(id)!
    if (r.parent_id == null) return ''
    const parent = pathOf(r.parent_id)
    return parent ? `${parent}/${r.name}` : r.name
  }
  const byPath = new Map<string, { id: string; type: string; hash: string | null }>()
  let rootId = ''
  for (const r of rows.results) {
    if (r.parent_id == null) rootId = r.id
    else byPath.set(pathOf(r.id), { id: r.id, type: r.type, hash: r.hash })
  }
  return { rootId, byPath }
}

/** Current doc texts by path (ProjectDO is the source of truth). */
export async function docTexts(projectId: string) {
  const { byPath } = await tree(projectId)
  const stub = env.PROJECT_DO.getByName(projectId)
  const out = new Map<string, string>()
  for (const [path, e] of byPath) {
    if (e.type !== 'doc') continue
    const d = (await stub.getDoc(e.id)) as unknown as { lines: string[] } | null
    out.set(path, d!.lines.join('\n'))
  }
  return out
}

/** A socket.io editor session that applies sharejs ops like the real client. */
export class Editor {
  versions = new Map<string, number>()
  constructor(public client: TestClient) {}
  static async open(projectId: string) {
    const u = await me()
    return new Editor(await TestClient.connect(projectId, { id: u.id, email: u.email, firstName: u.first_name, lastName: u.last_name }))
  }
  async join(docId: string) {
    const res = await this.client.call('joinDoc', docId, { encodeRanges: true })
    if (res[0] !== null) throw new Error(`joinDoc failed: ${JSON.stringify(res[0])}`)
    this.versions.set(docId, res[2] as number)
    return (res[1] as string[]).map(decodeFromWebsockets).join('\n')
  }
  async apply(docId: string, op: Array<{ p: number; i?: string; d?: string }>) {
    if (!this.versions.has(docId)) await this.join(docId)
    const v = this.versions.get(docId)!
    const ack = await this.client.call('applyOtUpdate', docId, { doc: docId, op, v })
    if (ack.length) throw new Error(`applyOtUpdate failed: ${JSON.stringify(ack)}`)
    this.versions.set(docId, v + 1)
  }
  close() {
    this.client.close()
  }
}

/** The frontend's SimpleBlobStore: GET /project/:id/blob/:hash, decoded BOM-preserving (project-snapshot.ts). */
export class HttpBlobStore extends BlobStoreBase {
  fetched: string[] = []
  constructor(private projectId: string) {
    super()
  }
  override async fetchString(hash: string) {
    this.fetched.push(hash)
    const res = await SELF.fetch(`${BASE}/project/${this.projectId}/blob/${hash}`)
    if (!res.ok) throw new Error(`blob ${hash}: ${res.status}`)
    return new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(await res.arrayBuffer())
  }
}

/** ProjectSnapshot.initialize + loadChanges + loadDocs, exactly as the editor does it. */
export async function loadProjectSnapshot(projectId: string): Promise<{ snapshot: Snapshot; version: number; blobs: HttpBlobStore }> {
  let res = await req('POST', `/project/${projectId}/flush`)
  if (res.status !== 204) throw new Error(`flush ${res.status}`)
  const { chunk: raw } = await json(`GET`, `/project/${projectId}/latest/history`)
  const chunk = Chunk.fromRaw(raw)
  const snapshot = chunk.getSnapshot()
  snapshot.applyAll(chunk.getChanges())
  let version = chunk.getEndVersion()
  // loadChanges
  res = await req('POST', `/project/${projectId}/flush`)
  let hasMore = true
  while (hasMore) {
    const page = await json(`GET`, `/project/${projectId}/changes?since=${version}&paginated=true`)
    const changes = page.changes.map((c: any) => Change.fromRaw(c)).filter((c: unknown) => c != null)
    snapshot.applyAll(changes)
    version += changes.length
    hasMore = page.hasMore
  }
  const blobs = new HttpBlobStore(projectId)
  for (const path of snapshot.getFilePathnames()) {
    const f = snapshot.getFile(path)!
    if (f.isEditable()) await f.load('eager', blobs)
  }
  return { snapshot, version, blobs }
}
