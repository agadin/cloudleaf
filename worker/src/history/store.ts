/**
 * History chunk store (replaces history-v1's chunk store + blob store for one project).
 *
 * Layout (modelled on Overleaf's project-history / history-v1 storage):
 *  - every change lives in ProjectDO SQLite `history_changes` (version = index, 0-based);
 *  - chunk k covers versions [k*CHUNK_SIZE, min((k+1)*CHUNK_SIZE, N)); its start snapshot (hash-only RawSnapshot,
 *    docs as `{hash, stringLength}`, binaries as `{hash, byteLength}`) is stored gzipped in R2 at
 *    R2Keys.historySnapshot(projectId, k*CHUNK_SIZE). Snapshots are materialised on demand the first time a chunk
 *    is read (previous snapshot + its changes, edited docs loaded from blobs and re-hashed); version 0 is empty.
 *  - getChunkAtVersion(v) returns the chunk with start < v <= end (older chunk at boundaries), like
 *    history-v1's chunk_store/mongo.js getChunkForVersion.
 */
import type { Env, ObjectId, ProjectDORpc } from '../contracts'
import { R2Keys } from '../contracts'
import { projectDO } from '../api/do'
import { ApiError } from '../api/ops'
import { gitBlobHash } from '../lib/hash'
import type { RawChange } from '../project-do/history'
import { Blob, BlobStoreBase, Change, Snapshot, type RawChunk, type RawSnapshot } from './.editor-core/index.js'

export const CHUNK_SIZE = 1000
/** Page size for GET /project/:id/changes (history-v1 returns at most one chunk's worth). */
export const CHANGES_PAGE = 1000
export const EMPTY_HASH = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'

/** Start version of the chunk holding version `v` (a boundary version belongs to the older chunk). */
export const chunkStartFor = (v: number) => (v <= 0 ? 0 : Math.floor((v - 1) / CHUNK_SIZE) * CHUNK_SIZE)

export class VersionNotFoundError extends ApiError {
  constructor(version: number) {
    super(404, { message: `version ${version} not found` })
  }
}

const utf8 = new TextEncoder()
const decodeUtf8 = (buf: ArrayBuffer) => new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(buf)

/** R2-backed blob store with project_blobs bookkeeping (history-v1 BlobStore). Text is decoded BOM-preserving. */
export class R2BlobStore extends BlobStoreBase {
  constructor(private env: Env, private projectId: ObjectId) {
    super()
  }

  override async fetchString(hash: string): Promise<string> {
    const obj = await this.env.BLOBS.get(R2Keys.blob(hash))
    if (!obj) throw new Error(`blob ${hash} not found`)
    return decodeUtf8(await obj.arrayBuffer())
  }

  async getBytes(hash: string): Promise<Uint8Array> {
    if (hash === EMPTY_HASH) return new Uint8Array(0)
    const obj = await this.env.BLOBS.get(R2Keys.blob(hash))
    if (!obj) throw new Error(`blob ${hash} not found`)
    return new Uint8Array(await obj.arrayBuffer())
  }

  /** Used by overleaf-editor-core HashFileData.toLazy for `{hash}`-only files. */
  async getBlob(hash: string) {
    if (hash === EMPTY_HASH) return new Blob(hash, 0, 0)
    const bytes = await this.getBytes(hash)
    let stringLength: number | undefined
    try {
      stringLength = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).length
    } catch {
      stringLength = undefined
    }
    return new Blob(hash, bytes.byteLength, stringLength)
  }

  /** Store a string blob (UTF-8, byte-exact incl. BOM) and register it for the project. */
  async putString(content: string): Promise<{ hash: string; byteLength: number; stringLength: number }> {
    const bytes = utf8.encode(content)
    const hash = await gitBlobHash(bytes)
    if (hash !== EMPTY_HASH) {
      const key = R2Keys.blob(hash)
      if (!(await this.env.BLOBS.head(key))) await this.env.BLOBS.put(key, bytes)
    }
    await this.env.DB.prepare('INSERT OR IGNORE INTO project_blobs (project_id, hash, byte_length) VALUES (?, ?, ?)')
      .bind(this.projectId, hash, bytes.byteLength)
      .run()
    return { hash, byteLength: bytes.byteLength, stringLength: content.length }
  }
}

async function gzipJson(value: unknown): Promise<ArrayBuffer> {
  const stream = new Response(JSON.stringify(value)).body!.pipeThrough(new CompressionStream('gzip'))
  return new Response(stream).arrayBuffer()
}
async function gunzipJson<T>(body: ReadableStream): Promise<T> {
  return JSON.parse(await new Response(body.pipeThrough(new DecompressionStream('gzip'))).text()) as T
}

export interface LoadedChunk {
  startVersion: number
  snapshot: RawSnapshot
  changes: RawChange[]
}

export const toRawChunk = (c: LoadedChunk): RawChunk => ({ history: { snapshot: c.snapshot, changes: c.changes }, startVersion: c.startVersion })

export class HistoryStore {
  readonly blobs: R2BlobStore
  private stub: ProjectDORpc | null = null
  private snapshots = new Map<number, Promise<RawSnapshot>>()

  constructor(private env: Env, readonly projectId: ObjectId) {
    this.blobs = new R2BlobStore(env, projectId)
  }

  async do(): Promise<ProjectDORpc> {
    this.stub ??= await projectDO(this.env, this.projectId)
    return this.stub
  }

  /** Current end version (number of recorded changes). */
  async version(): Promise<number> {
    return (await this.do()).historyVersion()
  }

  /** Raw changes with from <= version < to. */
  async getChanges(from: number, to: number): Promise<RawChange[]> {
    const stub = await this.do()
    const out: RawChange[] = []
    let v = from
    while (v < to) {
      const { changes } = await stub.getHistoryChanges(v, Math.min(CHANGES_PAGE, to - v))
      if (changes.length === 0) break
      for (const row of changes) out.push(row.change)
      v += changes.length
    }
    return out
  }

  /** One page of changes since `since` (GET /project/:id/changes?paginated=true). */
  async getChangesPage(since: number): Promise<{ changes: RawChange[]; hasMore: boolean }> {
    const { changes, hasMore } = await (await this.do()).getHistoryChanges(since, CHANGES_PAGE)
    return { changes: changes.map(r => r.change), hasMore }
  }

  /** Hash-only snapshot at a chunk start version (multiple of CHUNK_SIZE), materialising it if needed. */
  getChunkSnapshot(start: number): Promise<RawSnapshot> {
    if (start % CHUNK_SIZE !== 0) throw new Error(`not a chunk boundary: ${start}`)
    let p = this.snapshots.get(start)
    if (!p) {
      p = this.loadOrBuildSnapshot(start)
      this.snapshots.set(start, p)
      p.catch(() => this.snapshots.delete(start))
    }
    return p
  }

  private async loadOrBuildSnapshot(start: number): Promise<RawSnapshot> {
    if (start === 0) return { files: {} }
    const obj = await this.env.BLOBS.get(R2Keys.historySnapshot(this.projectId, start))
    if (obj) return gunzipJson<RawSnapshot>(obj.body)
    // Find the newest stored snapshot below `start` (avoids deep recursion after long gaps).
    let base = start - CHUNK_SIZE
    while (base > 0 && !(await this.env.BLOBS.head(R2Keys.historySnapshot(this.projectId, base)))) base -= CHUNK_SIZE
    let raw = await this.getChunkSnapshot(base)
    for (let v = base; v < start; v += CHUNK_SIZE) {
      const changes = await this.getChanges(v, v + CHUNK_SIZE)
      if (changes.length < CHUNK_SIZE) throw new Error(`history is shorter than snapshot version ${v + CHUNK_SIZE}`)
      raw = await this.materialise(raw, changes)
      await this.env.BLOBS.put(R2Keys.historySnapshot(this.projectId, v + CHUNK_SIZE), await gzipJson(raw), {
        httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip' },
      })
      this.snapshots.set(v + CHUNK_SIZE, Promise.resolve(raw))
    }
    return raw
  }

  /** Apply changes to a hash-only snapshot and re-hash every edited file (Snapshot.store equivalent). */
  async materialise(raw: RawSnapshot, changes: RawChange[]): Promise<RawSnapshot> {
    const snapshot = Snapshot.fromRaw(structuredClone(raw))
    snapshot.applyAll(changes.map(c => Change.fromRaw(c)))
    const out = snapshot.toRaw()
    for (const [pathname, file] of Object.entries(out.files)) {
      const pending = (file.operations?.length ?? 0) > 0 || file.content != null || (file.hash != null && file.stringLength == null && file.byteLength == null)
      if (!pending) continue
      const f = snapshot.getFile(pathname)!
      await f.load('eager', this.blobs)
      const content = f.isEditable() ? f.getContent() : null
      if (content == null) {
        out.files[pathname] = f.toRaw()
        continue
      }
      const blob = await this.blobs.putString(content)
      const next: typeof file = { hash: blob.hash, stringLength: blob.stringLength }
      if (file.metadata) next.metadata = file.metadata
      out.files[pathname] = next
    }
    return out
  }

  async chunkAt(start: number, end: number): Promise<LoadedChunk> {
    const [snapshot, changes] = await Promise.all([this.getChunkSnapshot(start), this.getChanges(start, end)])
    return { startVersion: start, snapshot, changes }
  }

  async latestChunk(): Promise<LoadedChunk> {
    const n = await this.version()
    const start = chunkStartFor(n)
    return this.chunkAt(start, n)
  }

  /** history-v1 getChunkAtVersion (404 for versions beyond the end). */
  async chunkAtVersion(v: number, n?: number): Promise<LoadedChunk> {
    n ??= await this.version()
    if (!(v >= 0) || v > n) throw new VersionNotFoundError(v)
    const start = chunkStartFor(v)
    return this.chunkAt(start, Math.min(start + CHUNK_SIZE, n))
  }

  /** Project snapshot at version v (files lazy; call file.load('eager', store.blobs) for content). */
  async snapshotAtVersion(v: number): Promise<Snapshot> {
    const n = await this.version()
    if (!(v >= 0) || v > n) throw new VersionNotFoundError(v)
    const start = chunkStartFor(v)
    const [raw, changes] = await Promise.all([this.getChunkSnapshot(start), this.getChanges(start, v)])
    const snapshot = Snapshot.fromRaw(structuredClone(raw))
    snapshot.applyAll(changes.map(c => Change.fromRaw(c)))
    return snapshot
  }
}
