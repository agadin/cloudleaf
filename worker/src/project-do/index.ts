/**
 * ProjectDO — one SQLite-backed Durable Object per project.
 * Drop-in replacement for Overleaf's real-time + document-updater for one project:
 * socket.io 0.9 over hibernating WebSockets, sharejs-text OT, ranges (tracked changes/comments),
 * op log, and a history-v1 change log. Mirrors Overleaf's real-time protocol (services/real-time).
 */
import { DurableObject } from 'cloudflare:workers'
import type { DocState, Env, ObjectId, ProjectDORpc, SessionUser } from '../contracts'
import { HDR_PROJECT, HDR_USER, R2Keys } from '../contracts'
import { gitBlobHash } from '../lib/hash'
import * as sio from './socketio'
import {
  OTError, MAX_UPDATE_SIZE, applyRanges, acceptChanges as acceptRangeChanges, buildRejectOp,
  deleteComment as deleteRangeComment, encodeJoinDocPayload, isObjectId, requiredPermission,
  sanitizeUpdate, shareJsHash, transformAndApply, validateCursor, validateJoinDocOptions, validateUpdate,
  type Ranges, type Update,
} from './ot'
import { diffAsShareJsOp } from './vendor/diff-codec'
import { addDocChange, removeDocChange, textUpdateToChange, type Origin, type RawChange, type RawOperation } from './history'
import { getProjectStore } from './store'
import { indexDocs } from '../api/search-index'
import { bumpDocCursor } from '../sync/cursor' // folder-sync change cursor

export type PrivilegeLevel = 'owner' | 'readAndWrite' | 'review' | 'readOnly'

/** Per-socket state; survives hibernation via serializeAttachment (≤16 KiB). */
export interface SocketAttachment {
  sid: string
  publicId: string
  user: SessionUser
  privilege: PrivilegeLevel | null
  joined: boolean
  docs: string[]
  cursor?: { row?: number; column?: number; doc_id?: string | null }
  cursorAt?: number
  connectedAt: number
}

interface DocRec {
  id: string
  snapshot: string
  version: number
  ranges: Ranges
  inR2: boolean
}

export const HEARTBEAT_INTERVAL_MS = 25_000
export const HEARTBEAT_TIMEOUT_MS = 70_000
export const OP_LOG_RETAIN = 1000
/** Master search: edited docs reach the D1 search index at most this long after the edit. */
export const SEARCH_INDEX_DELAY_MS = 10_000
const MAX_JOINED_DOCS = 300
/** Docs (text + ranges JSON) above this many UTF-8 bytes live in R2 (SQLite row cap is 2 MB). */
export const BIG_DOC_BYTES = 1_500_000
/** Large JSON values (ops, history changes) are split across rows of at most this many chars. */
const PART_CHARS = 400_000

const GENERIC_ERROR = 'Something went wrong in real-time service'

const canEdit = (p: PrivilegeLevel | null) => p === 'owner' || p === 'readAndWrite'
const canReview = (p: PrivilegeLevel | null) => canEdit(p) || p === 'review'
const canView = (p: PrivilegeLevel | null) => p != null

function chunk(s: string): string[] {
  if (s.length <= PART_CHARS) return [s]
  const parts: string[] = []
  for (let i = 0; i < s.length; i += PART_CHARS) parts.push(s.slice(i, i + PART_CHARS))
  return parts
}

class ClientError extends Error {
  constructor(message: string, public disconnect = false, public code?: string) {
    super(message)
  }
}

export class ProjectDO extends DurableObject<Env> implements ProjectDORpc {
  private sql: SqlStorage
  private docs = new Map<string, DocRec>()
  private queue: Promise<unknown> = Promise.resolve()
  private paths: Map<string, string> | null = null
  private pathsFetchedAt = 0
  private lastSeen = new WeakMap<WebSocket, number>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS docs (
        id TEXT PRIMARY KEY, text TEXT, in_r2 INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL,
        ranges TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT
      );
      CREATE TABLE IF NOT EXISTS op_log (
        doc_id TEXT NOT NULL, v INTEGER NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (doc_id, v, part)
      );
      CREATE TABLE IF NOT EXISTS history_changes (
        version INTEGER NOT NULL, part INTEGER NOT NULL, doc_id TEXT, doc_version INTEGER, ts INTEGER NOT NULL,
        user_id TEXT, data TEXT NOT NULL, PRIMARY KEY (version, part)
      );
      -- master search: docs edited since the last search-index flush (see flushSearchIndex)
      CREATE TABLE IF NOT EXISTS search_dirty (doc_id TEXT PRIMARY KEY);
    `)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(sio.HEARTBEAT, sio.NOOP))
  }

  // ===========================================================================
  // Meta
  // ===========================================================================
  private getMeta(k: string): string | null {
    const row = this.sql.exec<{ v: string }>('SELECT v FROM meta WHERE k = ?', k).toArray()[0]
    return row ? row.v : null
  }
  private setMeta(k: string, v: string) {
    this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v)
  }
  private get projectId(): string {
    const id = this.getMeta('project_id') ?? this.ctx.id.name
    if (!id) throw new Error('ProjectDO not initialised (call init(projectId))')
    return id
  }

  /** Run fn after all previously queued doc operations (DO-level lock for doc state). */
  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const p = this.queue.then(fn, fn)
    this.queue = p.catch(() => undefined)
    return p
  }

  // ===========================================================================
  // Doc storage
  // ===========================================================================
  private async loadDoc(docId: string): Promise<DocRec | null> {
    const cached = this.docs.get(docId)
    if (cached) return cached
    const row = this.sql
      .exec<{ text: string | null; in_r2: number; version: number; ranges: string }>(
        'SELECT text, in_r2, version, ranges FROM docs WHERE id = ?', docId)
      .toArray()[0]
    if (!row) return null
    let rec: DocRec
    if (row.in_r2) {
      const obj = await this.env.BLOBS.get(R2Keys.bigDoc(this.projectId, docId))
      if (!obj) throw new Error(`big doc ${docId} missing from R2`)
      const big = (await obj.json()) as { text: string; version: number; ranges: Ranges }
      rec = { id: docId, snapshot: big.text, version: big.version, ranges: big.ranges ?? {}, inR2: true }
    } else {
      rec = { id: docId, snapshot: row.text ?? '', version: row.version, ranges: JSON.parse(row.ranges), inR2: false }
    }
    // Re-check: another load may have raced while awaiting R2.
    const again = this.docs.get(docId)
    if (again) return again
    this.docs.set(docId, rec)
    return rec
  }

  /**
   * Durably persist a doc's new state, optionally with an op-log entry and a history change.
   * R2 (big docs) is written first, then one SQLite transaction, then storage.sync() — only
   * after this resolves do we ack/broadcast.
   */
  private async persistDoc(
    rec: DocRec,
    opts: { op?: Update; change?: { raw: RawChange; docVersion: number | null }; userId?: string | null; create?: boolean } = {},
  ) {
    const now = Date.now()
    const rangesJson = JSON.stringify(rec.ranges ?? {})
    const bytes = new TextEncoder().encode(rec.snapshot).byteLength + rangesJson.length
    const big = bytes > BIG_DOC_BYTES
    const key = R2Keys.bigDoc(this.projectId, rec.id)
    if (big) {
      await this.env.BLOBS.put(key, JSON.stringify({ text: rec.snapshot, version: rec.version, ranges: rec.ranges ?? {} }), {
        httpMetadata: { contentType: 'application/json' },
      })
    }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO docs (id, text, in_r2, version, ranges, created_at, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET text = excluded.text, in_r2 = excluded.in_r2, version = excluded.version,
           ranges = excluded.ranges, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        rec.id, big ? null : rec.snapshot, big ? 1 : 0, rec.version, big ? '{}' : rangesJson, now, now, opts.userId ?? null,
      )
      if (opts.op) {
        const parts = chunk(JSON.stringify(opts.op))
        parts.forEach((data, part) => this.sql.exec('INSERT OR REPLACE INTO op_log (doc_id, v, part, data) VALUES (?, ?, ?, ?)', rec.id, opts.op!.v, part, data))
        this.sql.exec('DELETE FROM op_log WHERE doc_id = ? AND v < ?', rec.id, rec.version - OP_LOG_RETAIN)
      }
      if (opts.change) this.appendHistory(opts.change.raw, rec.id, opts.change.docVersion)
    })
    if (!big && rec.inR2) {
      // shrank below the threshold: drop the R2 copy (after SQLite holds the content)
      await this.env.BLOBS.delete(key)
    }
    rec.inR2 = big
    await this.ctx.storage.sync()
    await this.markSearchDirty(rec.id)
  }

  // ===========================================================================
  // Master-search indexing hook. Every persisted doc change (and doc delete)
  // marks the doc dirty in SQLite; the alarm (heartbeat alarm, or one set ~10 s out) pushes the dirty
  // docs' text to the D1 FTS index via worker/src/api/search-index.ts. Best effort: failures are logged
  // and the dashboard's search lazily rebuilds projects it has never indexed.
  // ===========================================================================
  private cursorBumpedAt = 0 // folder sync, see below
  private async markSearchDirty(docId: string) {
    this.sql.exec('INSERT OR IGNORE INTO search_dirty (doc_id) VALUES (?)', docId)
    // Folder sync: leading-edge bump of the D1 change cursor (at most one D1 write
    // per 5 s per project) so desktop clients see edits within seconds; the flush below adds a trailing bump.
    if (Date.now() - this.cursorBumpedAt > 5_000) {
      this.cursorBumpedAt = Date.now()
      void bumpDocCursor(this.env.DB, this.projectId).catch(() => {})
    }
    const due = Date.now() + SEARCH_INDEX_DELAY_MS
    const cur = await this.ctx.storage.getAlarm()
    if (cur == null || cur > due) await this.ctx.storage.setAlarm(due)
  }

  private async flushSearchIndex() {
    const ids = this.sql.exec<{ doc_id: string }>('SELECT doc_id FROM search_dirty').toArray().map(r => r.doc_id)
    if (!ids.length) return
    // clear first: edits arriving during the flush re-mark their doc for the next alarm
    this.sql.exec('DELETE FROM search_dirty')
    try {
      const docs = await this.serial(async () => {
        const out: Array<{ id: string; text: string | null }> = []
        for (const id of ids) out.push({ id, text: (await this.loadDoc(id))?.snapshot ?? null })
        return out
      })
      await indexDocs(this.env.DB, this.projectId, docs)
    } catch (e) {
      console.warn('search index flush failed', this.projectId, e instanceof Error ? e.message : e)
    }
    // Folder sync: bump the project's cheap D1 doc-change cursor so desktop clients
    // polling GET /api/cloudleaf/sync/projects notice doc edits without waking this DO. Best effort.
    try {
      await bumpDocCursor(this.env.DB, this.projectId)
    } catch (e) {
      console.warn('sync cursor bump failed', this.projectId, e instanceof Error ? e.message : e)
    }
  }

  private appendHistory(raw: RawChange, docId: string | null, docVersion: number | null) {
    const version = Number(this.getMeta('history_version') ?? '0')
    const parts = chunk(JSON.stringify(raw))
    const userId = (raw.v2Authors && raw.v2Authors[0]) ?? null
    const ts = Date.parse(raw.timestamp)
    parts.forEach((data, part) =>
      this.sql.exec(
        'INSERT INTO history_changes (version, part, doc_id, doc_version, ts, user_id, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
        version, part, docId, docVersion, ts, userId, data,
      ),
    )
    this.setMeta('history_version', String(version + 1))
  }

  private getOps(docId: string, from: number, to: number): Update[] {
    if (to <= from) return []
    const rows = this.sql
      .exec<{ v: number; part: number; data: string }>(
        'SELECT v, part, data FROM op_log WHERE doc_id = ? AND v >= ? AND v < ? ORDER BY v, part', docId, from, to)
      .toArray()
    const out: Update[] = []
    let cur = ''
    let curV = -1
    for (const r of rows) {
      if (r.v !== curV) {
        if (curV !== -1) out.push(JSON.parse(cur))
        cur = ''
        curV = r.v
      }
      cur += r.data
    }
    if (curV !== -1) out.push(JSON.parse(cur))
    return out
  }

  private async resolvePath(docId: string, forceRefresh = false): Promise<string> {
    if (forceRefresh || !this.paths || (!this.paths.has(docId) && Date.now() - this.pathsFetchedAt > 5000)) {
      try {
        const entities = await getProjectStore(this.env).listEntities(this.projectId)
        this.paths = new Map(entities.filter(e => e.type === 'doc').map(e => [e.id, e.path]))
        this.pathsFetchedAt = Date.now()
      } catch {
        this.paths ??= new Map()
      }
    }
    return this.paths.get(docId) ?? docId
  }

  // ===========================================================================
  // Core update path (UpdateManager.applyUpdate)
  // ===========================================================================
  private async applyUpdateLocked(docId: string, update: Update, beforeBroadcast?: () => void): Promise<Update> {
    sanitizeUpdate(update)
    const doc = await this.loadDoc(docId)
    if (!doc) throw new OTError(`document not found: ${docId}`)
    const oldSnapshot = doc.snapshot
    const prevOps = update.v >= 0 && update.v < doc.version ? this.getOps(docId, update.v, doc.version) : []
    const result = transformAndApply(oldSnapshot, doc.version, update, prevOps)
    if (result.kind === 'dup') {
      beforeBroadcast?.()
      this.broadcastApplied(result.update)
      return result.update
    }
    if (result.checkHash && (await shareJsHash(result.rawSnapshot)) !== update.hash) throw new OTError('Invalid hash')
    let rangesResult
    try {
      rangesResult = applyRanges(doc.ranges, [update], result.lines)
    } catch (e) {
      throw new OTError((e as Error).message)
    }
    let change: RawChange | null = null
    const hu = rangesResult.historyUpdates[0]
    if (hu) {
      const path = await this.resolvePath(docId)
      change = textUpdateToChange(hu, docId, path, oldSnapshot.length)
    }
    const next: DocRec = { ...doc, snapshot: result.snapshot, version: update.v + 1, ranges: rangesResult.newRanges }
    await this.persistDoc(next, {
      op: update,
      change: change ? { raw: change, docVersion: update.v } : undefined,
      userId: update.meta?.user_id ?? null,
    })
    this.docs.set(docId, next)
    beforeBroadcast?.()
    this.broadcastApplied(update)
    return update
  }

  /** DocumentUpdaterController._applyUpdateFromDocumentUpdater */
  private broadcastApplied(update: Update) {
    const source = update.meta?.source
    const full = sio.encodeEvent('otUpdateApplied', update)
    const ack = sio.encodeEvent('otUpdateApplied', { v: update.v, doc: update.doc })
    for (const { ws, att } of this.joinedSockets()) {
      if (att.publicId === source) this.send(ws, ack)
      else if (!update.dup) this.send(ws, full)
    }
  }

  /** DocumentUpdaterController._processErrorFromDocumentUpdater */
  private broadcastOtError(docId: string, error: string) {
    const message = { project_id: this.projectId, doc_id: docId, error }
    for (const { ws, att } of this.joinedSockets()) {
      if (!att.docs.includes(docId)) continue
      this.send(ws, sio.encodeEvent('otUpdateError', error, message))
      this.disconnect(ws)
    }
  }

  // ===========================================================================
  // Sockets
  // ===========================================================================
  private *joinedSockets(): Generator<{ ws: WebSocket; att: SocketAttachment }> {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null
      if (att?.joined) yield { ws, att }
    }
  }

  private send(ws: WebSocket, data: string) {
    try {
      ws.send(data)
    } catch {
      // socket already closed
    }
  }

  private disconnect(ws: WebSocket, delayMs = 0) {
    const go = () => {
      this.send(ws, sio.DISCONNECT)
      try {
        ws.close(1000, 'disconnect')
      } catch {
        // already closed
      }
    }
    if (delayMs > 0) setTimeout(go, delayMs)
    else go()
  }

  private emitAll(event: string, args: unknown[], except?: WebSocket) {
    const pkt = sio.encodeEvent(event, ...args)
    for (const { ws } of this.joinedSockets()) if (ws !== except) this.send(ws, pkt)
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('expected websocket', { status: 426 })
    }
    const projectId = request.headers.get(HDR_PROJECT)
    const userJson = request.headers.get(HDR_USER)
    if (!projectId || !isObjectId(projectId) || !userJson) return new Response('handshake unauthorized', { status: 403 })
    const user = JSON.parse(userJson) as SessionUser
    if (!this.getMeta('project_id')) this.setMeta('project_id', projectId)

    const url = new URL(request.url)
    const sid = url.pathname.split('/').pop() || sio.newSid()
    const pair = new WebSocketPair()
    const [client, server] = [pair[0], pair[1]]
    this.ctx.acceptWebSocket(server)
    const att: SocketAttachment = {
      sid, publicId: sio.newPublicId(), user, privilege: null, joined: false, docs: [], connectedAt: Date.now(),
    }
    server.serializeAttachment(att)
    this.lastSeen.set(server, Date.now())
    server.send(sio.CONNECT)
    await this.ensureHeartbeat()

    // RT auto-joins the project right after connect (Router.js:703-717)
    let joined: Awaited<ReturnType<ReturnType<typeof getProjectStore>['buildJoinProjectJson']>> = null
    try {
      joined = await getProjectStore(this.env).buildJoinProjectJson(projectId, user)
    } catch {
      server.send(sio.encodeEvent('connectionRejected', { message: 'error' }))
      this.disconnect(server)
      return new Response(null, { status: 101, webSocket: client })
    }
    if (!joined) {
      server.send(sio.encodeEvent('connectionRejected', { message: 'not authorized' }))
      this.disconnect(server)
      return new Response(null, { status: 101, webSocket: client })
    }
    att.privilege = joined.permissionsLevel
    att.joined = true
    server.serializeAttachment(att)
    server.send(
      sio.encodeEvent('joinProjectResponse', {
        publicId: att.publicId,
        project: joined.project,
        permissionsLevel: joined.permissionsLevel,
        protocolVersion: 2,
      }),
    )
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    this.lastSeen.set(ws, Date.now())
    if (typeof message !== 'string') return
    const packet = sio.decodePacket(message)
    if (!packet) return
    switch (packet.type) {
      case 'disconnect':
        this.onLeave(ws)
        try {
          ws.close(1000, 'client disconnect')
        } catch {
          /* already closed */
        }
        return
      case 'heartbeat':
        this.send(ws, sio.NOOP)
        return
      case 'event':
        await this.onEvent(ws, packet)
        return
      default:
        return
    }
  }

  async webSocketClose(ws: WebSocket, code: number, _reason: string, _wasClean: boolean) {
    this.onLeave(ws)
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'closing')
    } catch {
      /* already closed */
    }
  }

  async webSocketError(ws: WebSocket) {
    this.onLeave(ws)
  }

  /** WebsocketController.leaveProject */
  private onLeave(ws: WebSocket) {
    const att = ws.deserializeAttachment() as SocketAttachment | null
    if (!att?.joined) return
    att.joined = false
    try {
      ws.serializeAttachment(att)
    } catch {
      /* closed */
    }
    this.emitAll('clientTracking.clientDisconnected', [att.publicId], ws)
  }

  private async ensureHeartbeat() {
    const cur = await this.ctx.storage.getAlarm()
    if (cur == null) await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT_INTERVAL_MS)
  }

  /** Heartbeat: `2::` to every socket every ~25 s; drop sockets silent for > 70 s. */
  async alarm() {
    await this.flushSearchIndex() // master-search hook (see markSearchDirty)
    const now = Date.now()
    const sockets = this.ctx.getWebSockets()
    let alive = 0
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as SocketAttachment | null
      const auto = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0
      const last = Math.max(auto, this.lastSeen.get(ws) ?? 0, att?.connectedAt ?? 0)
      if (now - last > HEARTBEAT_TIMEOUT_MS) {
        this.onLeave(ws)
        this.disconnect(ws)
        continue
      }
      this.send(ws, sio.HEARTBEAT)
      alive++
    }
    if (alive > 0) await this.ctx.storage.setAlarm(now + HEARTBEAT_INTERVAL_MS)
  }

  // ===========================================================================
  // Client → server events (Router.js / WebsocketController.js)
  // ===========================================================================
  private async onEvent(ws: WebSocket, p: Extract<sio.Packet, { type: 'event' }>) {
    const att = ws.deserializeAttachment() as SocketAttachment
    const hasCb = p.ack === true && p.id != null
    const reply = (...args: unknown[]) => {
      if (hasCb) this.send(ws, sio.encodeAck(p.id!, args))
    }
    const fail = (e: unknown) => {
      if (e instanceof ClientError) {
        reply(e.code !== undefined ? { message: e.message, code: e.code } : { message: e.message })
        if (e.disconnect) this.disconnect(ws, 100)
      } else {
        console.error('realtime error', p.name, e)
        reply({ message: GENERIC_ERROR })
      }
    }
    try {
      switch (p.name) {
        case 'joinDoc':
          if (!hasCb) return
          reply(null, ...(await this.onJoinDoc(ws, att, p.args)))
          return
        case 'leaveDoc':
          if (!hasCb) return
          if (!isObjectId(p.args[0])) throw new ClientError('invalid', true)
          reply(null)
          return
        case 'applyOtUpdate':
          if (!hasCb) throw new ClientError('unexpected arguments')
          await this.onApplyOtUpdate(ws, att, p.args, () => reply())
          return
        case 'clientTracking.getConnectedUsers':
          if (!hasCb) return
          reply(null, att.joined ? this.connectedUsers() : [])
          return
        case 'clientTracking.updatePosition':
          this.onUpdatePosition(ws, att, p.args[0])
          reply()
          return
        case 'debug':
          reply({
            serverTime: Date.now(), data: p.args[0] ?? null,
            client: { publicId: att.publicId, remoteIp: '', userAgent: '', connected: true, connectedAt: att.connectedAt },
            server: {},
          })
          return
        default:
          // no listener upstream → silently ignored (clientPong, debug.getHostname, …)
          return
      }
    } catch (e) {
      fail(e)
    }
  }

  private async onJoinDoc(ws: WebSocket, att: SocketAttachment, args: unknown[]): Promise<unknown[]> {
    // Variadic: (docId) | (docId, fromVersion) | (docId, options) | (docId, fromVersion, options)
    let [docId, fromVersion, options] = args as [unknown, unknown, unknown]
    if (args.length === 1) {
      fromVersion = -1
      options = {}
    } else if (args.length === 2 && typeof fromVersion === 'number') {
      options = {}
    } else if (args.length === 2 && typeof fromVersion === 'object' && fromVersion !== null) {
      options = fromVersion
      fromVersion = -1
    } else if (args.length === 3 && typeof fromVersion === 'number' && typeof options === 'object' && options !== null) {
      // as expected
    } else {
      throw new ClientError('unexpected arguments')
    }
    if (!isObjectId(docId)) throw new ClientError('invalid', true)
    const verr = validateJoinDocOptions(options, fromVersion)
    if (verr) throw new ClientError(verr, true)
    if (!att.joined) throw new ClientError('no project_id found on client')
    if (!canView(att.privilege)) throw new ClientError('not authorized')
    const opts = options as { encodeRanges?: boolean }
    const from = fromVersion as number

    const { doc, ops } = await this.serial(async () => {
      const doc = await this.loadDoc(docId)
      if (!doc) throw new Error(`doc not found: ${docId}`)
      let ops: Update[] = []
      if (from !== -1) {
        if (from > doc.version) throw new ClientError('doc updater could not load requested ops')
        ops = this.getOps(docId, from, doc.version)
        if (ops.length !== doc.version - from) throw new ClientError('doc updater could not load requested ops')
      }
      return { doc: { lines: doc.snapshot.split('\n'), version: doc.version, ranges: doc.ranges }, ops }
    })
    let payload
    try {
      payload = encodeJoinDocPayload(doc.lines, doc.ranges, !!opts.encodeRanges)
    } catch {
      throw new Error('error encoding line uri component')
    }
    // AuthorizationManager.addAccessToDoc — re-read in case of concurrent mutation
    const fresh = (ws.deserializeAttachment() as SocketAttachment) ?? att
    if (!fresh.docs.includes(docId)) {
      fresh.docs.push(docId)
      // attachments are capped at 16 KiB: keep the most recently joined docs
      if (fresh.docs.length > MAX_JOINED_DOCS) fresh.docs.splice(0, fresh.docs.length - MAX_JOINED_DOCS)
      ws.serializeAttachment(fresh)
    }
    att.docs = fresh.docs
    return [payload.lines, doc.version, ops, payload.ranges, 'sharejs-text-ot', { canSkipLeaveDoc: true }]
  }

  private async onApplyOtUpdate(ws: WebSocket, att: SocketAttachment, args: unknown[], ack: () => void) {
    const [docId, raw] = args
    if (!isObjectId(docId)) throw new ClientError('invalid', true)
    const verr = validateUpdate(raw)
    if (verr) throw new ClientError(verr, true)
    const update = raw as Update
    if (!att.joined) throw new ClientError('no project_id found on client')
    const need = requiredPermission(update)
    const allowed = att.docs.includes(docId) && (need === 'view' ? canView(att.privilege) : need === 'review' ? canReview(att.privilege) : canEdit(att.privilege))
    if (!allowed) throw new ClientError('not authorized', true)
    if (update.doc && update.doc !== docId) {
      throw new ClientError('update.doc must be identical to docId parameter in applyOtUpdate(docId, update)', false, undefined)
    }
    update.doc = docId
    update.meta = { ...(update.meta ?? {}), source: att.publicId, user_id: att.user.id }

    if (JSON.stringify(update).length > MAX_UPDATE_SIZE) {
      ack() // mark as received — the client must not resend it
      setTimeout(() => {
        const message = { project_id: this.projectId, doc_id: docId, error: 'update is too large' }
        this.send(ws, sio.encodeEvent('otUpdateError', message.error, message))
        this.disconnect(ws)
      }, 100)
      return
    }

    let acked = false
    const ackOnce = () => {
      if (!acked) {
        acked = true
        ack()
      }
    }
    try {
      await this.serial(() => this.applyUpdateLocked(docId, update, ackOnce))
    } catch (e) {
      // Upstream acks on queueing, then reports apply failures via otUpdateError + disconnect.
      ackOnce()
      const msg = e instanceof Error ? e.message : String(e)
      this.broadcastOtError(docId, msg)
      return
    }
    ackOnce()
    void this.touch(att.user.id)
  }

  private touchedAt = 0
  private async touch(userId: string) {
    // lastUpdated / lastUpdatedBy in D1, at most once a minute
    if (Date.now() - this.touchedAt < 60_000) return
    this.touchedAt = Date.now()
    try {
      await getProjectStore(this.env).touchProject(this.projectId, userId)
    } catch {
      /* best effort */
    }
  }

  private onUpdatePosition(ws: WebSocket, att: SocketAttachment, cursor: unknown) {
    const verr = validateCursor(cursor)
    if (verr) throw new ClientError(verr, true)
    const c = cursor as { row?: number; column?: number; doc_id?: string | null }
    if (!att.joined || !c.doc_id || !att.docs.includes(c.doc_id)) return // silently ignored upstream
    const { firstName, lastName, email, id } = att.user
    const data = {
      ...c,
      id: att.publicId,
      user_id: id,
      email,
      name: firstName && lastName ? `${firstName} ${lastName}` : firstName || lastName || '',
    }
    att.cursor = { row: c.row, column: c.column, doc_id: c.doc_id }
    att.cursorAt = Date.now()
    ws.serializeAttachment(att)
    this.emitAll('clientTracking.clientUpdated', [data])
  }

  private connectedUsers() {
    const now = Date.now()
    const users = []
    for (const { att } of this.joinedSockets()) {
      const last = att.cursorAt ?? att.connectedAt
      users.push({
        client_id: att.publicId,
        user_id: att.user.id,
        first_name: att.user.firstName,
        last_name: att.user.lastName,
        email: att.user.email,
        ...(att.cursor ? { cursorData: att.cursor } : {}),
        last_updated_at: last,
        connected: true,
        client_age: (now - last) / 1000,
      })
    }
    return users
  }

  // ===========================================================================
  // RPC (ProjectDORpc)
  // ===========================================================================
  async init(projectId: ObjectId): Promise<void> {
    const cur = this.getMeta('project_id')
    if (cur && cur !== projectId) throw new Error(`ProjectDO already bound to ${cur}`)
    if (!cur) this.setMeta('project_id', projectId)
  }

  async emitToRoom(event: string, ...args: unknown[]): Promise<void> {
    // path cache invalidation on tree changes (history pathnames)
    if (['reciveNewDoc', 'reciveEntityRename', 'reciveEntityMove', 'removeEntity'].includes(event)) this.paths = null
    for (const { ws, att } of this.joinedSockets()) {
      if (this.shouldDisconnect(att, event, args)) {
        if (event !== 'project:collaboratorAccessLevel:changed') this.send(ws, sio.encodeEvent('project:access:revoked'))
        this.onLeave(ws)
        this.disconnect(ws)
      } else if (event !== 'userRemovedFromProject') {
        this.send(ws, sio.encodeEvent(event, ...args))
      }
    }
  }

  /** WebsocketLoadBalancer.shouldDisconnectClient (no restricted/token users here). */
  private shouldDisconnect(att: SocketAttachment, event: string, args: unknown[]): boolean {
    if (event === 'userRemovedFromProject') return args.includes(att.user.id)
    if (event === 'project:collaboratorAccessLevel:changed') return (args[0] as { userId?: string })?.userId === att.user.id
    return false
  }

  async emitToDoc(docId: ObjectId, event: string, ...args: unknown[]): Promise<void> {
    const pkt = sio.encodeEvent(event, ...args)
    for (const { ws, att } of this.joinedSockets()) if (att.docs.includes(docId)) this.send(ws, pkt)
  }

  // History: optional `origin` (e.g. {kind:'file-restore',...}) is recorded on the add-file change.
  async createDoc(docId: ObjectId, lines: string[], userId: ObjectId | null, origin?: Origin): Promise<void> {
    await this.serial(async () => {
      if (await this.loadDoc(docId)) return // idempotent
      const snapshot = lines.join('\n')
      const rec: DocRec = { id: docId, snapshot, version: 0, ranges: {}, inR2: false }
      const hash = await gitBlobHash(snapshot)
      await this.env.BLOBS.put(R2Keys.blob(hash), snapshot)
      const path = await this.resolvePath(docId, true)
      await this.persistDoc(rec, { change: { raw: addDocChange(path, hash, snapshot.length, userId, Date.now(), origin), docVersion: 0 }, userId, create: true })
      this.docs.set(docId, rec)
    })
  }

  // History: optional origin/userId are recorded on the remove-file history change.
  async deleteDoc(docId: ObjectId, origin?: Origin, userId?: ObjectId | null): Promise<void> {
    await this.serial(async () => {
      const doc = await this.loadDoc(docId)
      if (!doc) return
      const path = await this.resolvePath(docId)
      this.ctx.storage.transactionSync(() => {
        this.sql.exec('DELETE FROM docs WHERE id = ?', docId)
        this.sql.exec('DELETE FROM op_log WHERE doc_id = ?', docId)
        const removal = removeDocChange(path, userId ?? null)
        if (origin) removal.origin = origin
        this.appendHistory(removal, docId, doc.version)
      })
      this.docs.delete(docId)
      if (doc.inR2) await this.env.BLOBS.delete(R2Keys.bigDoc(this.projectId, docId))
      await this.ctx.storage.sync()
      await this.markSearchDirty(docId) // drop it from the search index
    })
  }

  async getDoc(docId: ObjectId): Promise<DocState | null> {
    return this.serial(async () => {
      const doc = await this.loadDoc(docId)
      if (!doc) return null
      return { lines: doc.snapshot.split('\n'), version: doc.version, ranges: structuredClone(doc.ranges) as DocState['ranges'] }
    })
  }

  // History: optional `origin` overrides the default {kind: source} history origin (restores).
  async setDocLines(docId: ObjectId, lines: string[], userId: ObjectId | null, source: string, origin?: Origin): Promise<void> {
    const exists = await this.serial(() => this.loadDoc(docId))
    if (!exists) return this.createDoc(docId, lines, userId, origin)
    await this.serial(async () => {
      const doc = (await this.loadDoc(docId))!
      const op = diffAsShareJsOp(doc.snapshot.split('\n'), lines)
      if (op.length === 0) return
      const update: Update = { doc: docId, op, v: doc.version, meta: { user_id: userId, type: 'external', source, ...(origin ? { origin } : {}) } }
      await this.applyUpdateLocked(docId, update)
    })
  }

  /**
   * Folder sync: setDocLines guarded by a content check, atomically inside the doc lock.
   * Applies only if the doc's current text hashes (git blob sha1 of lines.join('\n')) to `baseHash`; otherwise
   * nothing changes and `ok: false` is returned with the current hash/version (the sync API answers 409).
   * The edit goes through applyUpdateLocked, so open editors receive it live as an ordinary OT update.
   */
  async setDocLinesIfHash(
    docId: ObjectId, lines: string[], baseHash: string, userId: ObjectId | null, source: string, origin?: Origin,
  ): Promise<{ ok: boolean; hash: string; version: number } | null> {
    return this.serial(async () => {
      const doc = await this.loadDoc(docId)
      if (!doc) return null
      const current = await gitBlobHash(doc.snapshot)
      if (current !== baseHash) return { ok: false, hash: current, version: doc.version }
      const op = diffAsShareJsOp(doc.snapshot.split('\n'), lines)
      if (op.length > 0) {
        const update: Update = { doc: docId, op, v: doc.version, meta: { user_id: userId, type: 'external', source, ...(origin ? { origin } : {}) } }
        await this.applyUpdateLocked(docId, update)
      }
      const after = (await this.loadDoc(docId))!
      return { ok: true, hash: await gitBlobHash(after.snapshot), version: after.version }
    })
  }

  async getAllDocs(): Promise<Record<ObjectId, { lines: string[]; version: number }>> {
    return this.serial(async () => {
      const out: Record<string, { lines: string[]; version: number }> = {}
      const ids = this.sql.exec<{ id: string }>('SELECT id FROM docs').toArray()
      for (const { id } of ids) {
        const d = await this.loadDoc(id)
        if (d) out[id] = { lines: d.snapshot.split('\n'), version: d.version }
      }
      return out
    })
  }

  async acceptChanges(docId: ObjectId, changeIds: string[]): Promise<void> {
    await this.serial(async () => {
      const doc = await this.loadDoc(docId)
      if (!doc) throw new Error(`document not found: ${docId}`)
      const next = { ...doc, ranges: acceptRangeChanges(doc.ranges, changeIds) }
      await this.persistDoc(next)
      this.docs.set(docId, next)
    })
  }

  async rejectChanges(docId: ObjectId, changeIds: string[], userId: ObjectId): Promise<void> {
    await this.serial(async () => {
      const doc = await this.loadDoc(docId)
      if (!doc) throw new Error(`document not found: ${docId}`)
      const op = buildRejectOp(doc.ranges, changeIds, doc.snapshot)
      if (op.length === 0) return
      await this.applyUpdateLocked(docId, { doc: docId, op, v: doc.version, meta: { user_id: userId, source: 'reject-changes' } })
    })
  }

  async deleteComment(docId: ObjectId, commentId: string, _userId: ObjectId): Promise<void> {
    await this.serial(async () => {
      const doc = await this.loadDoc(docId)
      if (!doc) throw new Error(`document not found: ${docId}`)
      const next = { ...doc, ranges: deleteRangeComment(doc.ranges, commentId) }
      await this.persistDoc(next)
      this.docs.set(docId, next)
    })
  }

  async getRanges(): Promise<Array<{ id: ObjectId; ranges: DocState['ranges'] }>> {
    return this.serial(async () => {
      const out: Array<{ id: string; ranges: DocState['ranges'] }> = []
      const ids = this.sql.exec<{ id: string }>('SELECT id FROM docs').toArray()
      for (const { id } of ids) {
        const d = await this.loadDoc(id)
        if (d && (d.ranges.changes?.length || d.ranges.comments?.length)) out.push({ id, ranges: structuredClone(d.ranges) as DocState['ranges'] })
      }
      return out
    })
  }

  async connectedCount(): Promise<number> {
    return this.ctx.getWebSockets().length
  }

  /** Purge everything for this project (after project delete): sockets, alarm, SQLite, R2 big docs. */
  async destroy(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(1000, 'project deleted') } catch {}
    }
    await this.ctx.storage.deleteAlarm()
    let pid: string | null = null
    try { pid = this.projectId } catch {}
    if (pid) {
      const prefix = R2Keys.bigDoc(pid, '')
      let cursor: string | undefined
      do {
        const list = await this.env.BLOBS.list({ prefix, cursor })
        if (list.objects.length) await this.env.BLOBS.delete(list.objects.map(o => o.key))
        cursor = list.truncated ? list.cursor : undefined
      } while (cursor)
    }
    await this.ctx.storage.deleteAll()
  }

  // ---------- History RPCs ----------

  /** Current history-v1 project version (number of recorded changes). */
  async historyVersion(): Promise<number> {
    return Number(this.getMeta('history_version') ?? '0')
  }

  /** Changes with version >= since (RawChange JSON), at most `limit`. */
  async getHistoryChanges(since: number, limit = 1000): Promise<{ changes: Array<{ version: number; docId: string | null; docVersion: number | null; ts: number; userId: string | null; change: RawChange }>; hasMore: boolean }> {
    const rows = this.sql
      .exec<{ version: number; part: number; doc_id: string | null; doc_version: number | null; ts: number; user_id: string | null; data: string }>(
        'SELECT version, part, doc_id, doc_version, ts, user_id, data FROM history_changes WHERE version >= ? AND version < ? ORDER BY version, part',
        since, since + limit)
      .toArray()
    const out: Array<{ version: number; docId: string | null; docVersion: number | null; ts: number; userId: string | null; change: RawChange }> = []
    let buf = ''
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!
      buf += r.data
      if (i === rows.length - 1 || rows[i + 1]!.version !== r.version) {
        out.push({ version: r.version, docId: r.doc_id, docVersion: r.doc_version, ts: r.ts, userId: r.user_id, change: JSON.parse(buf) })
        buf = ''
      }
    }
    const total = await this.historyVersion()
    return { changes: out, hasMore: since + limit < total }
  }

  /** Record a project-structure change (file add/rename/delete from the api) in the same version sequence. */
  async recordHistoryChange(operations: RawOperation[], userId: ObjectId | null, origin?: Origin): Promise<number> {
    return this.serial(async () => {
      const raw: RawChange = { operations, timestamp: new Date().toISOString(), authors: [], v2Authors: userId ? [userId] : [] }
      if (origin) raw.origin = origin
      // History: structure changes (rename/move) invalidate the docId→path cache, so later
      // edits are recorded under the new pathname (the api updates D1 before calling this).
      this.paths = null
      const v = await this.historyVersion()
      this.ctx.storage.transactionSync(() => this.appendHistory(raw, null, null))
      await this.ctx.storage.sync()
      return v
    })
  }
}
