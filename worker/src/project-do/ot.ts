/**
 * Pure OT / ranges logic, ported from overleaf-cep document-updater
 * (UpdateManager, ShareJsUpdateManager, sharejs/server/model.js applyOp, RangesManager)
 * and real-time (Router.js validation, WebsocketController.joinDoc encoding).
 * Copyright Overleaf (AGPL-3.0) for the ported logic.
 *
 * No I/O here: the ProjectDO feeds in the doc snapshot + previous ops and persists the result.
 */
import text from './vendor/sharejs-text.js'
import type { Op, Component } from './vendor/sharejs-text'
import RangesTracker from './vendor/ranges-tracker.js'
import type { TrackedChange, Comment } from './vendor/ranges-tracker'

export type { Op, Component, TrackedChange, Comment }

export interface Ranges {
  changes?: TrackedChange[]
  comments?: Comment[]
}

export interface UpdateMeta {
  source?: string
  user_id?: string | null
  ts?: number
  tc?: string
  type?: string // 'external'
  origin?: import('./history').Origin
}

/** opData as stored in the op log and broadcast (`otUpdateApplied` to non-senders). */
export interface Update {
  doc?: string
  op: Op
  v: number
  lastV?: number
  hash?: string
  dupIfSource?: string[]
  meta?: UpdateMeta
  dup?: boolean
}

export const MAX_AGE_OF_OP = 80 // ShareJsUpdateManager MAX_AGE_OF_OP
export const MAX_DOC_LENGTH = 2 * 1024 * 1024 // document-updater max_doc_length (chars)
export const MAX_UPDATE_SIZE = 7 * 1024 * 1024 + 64 * 1024 // real-time maxUpdateSize (JSON length)
export const MAX_COMMENTS = 500
export const MAX_CHANGES = 2000

export class OTError extends Error {}

export const isInsert = (op: Component): op is Extract<Component, { i: string }> => 'i' in op && op.i != null
export const isDelete = (op: Component): op is Extract<Component, { d: string }> => 'd' in op && op.d != null
export const isComment = (op: Component): op is Extract<Component, { c: string }> => 'c' in op && op.c != null

export const splitLines = (snapshot: string) => snapshot.split(/\r\n|\n|\r/)

/** UpdateManager._sanitizeUpdate: replaces ALL surrogates (even valid pairs) in inserts with U+FFFD. Parity quirk. */
export function sanitizeUpdate(update: Update): Update {
  for (const op of update.op || []) {
    if (isInsert(op)) op.i = op.i.replace(/[\uD800-\uDFFF]/g, '�')
  }
  return update
}

/** `unescape(encodeURIComponent(text))` — UTF-8 bytes as Latin-1 chars (joinDoc wire encoding). */
export function encodeForWebsockets(s: string): string {
  // encodeURIComponent throws URIError on lone surrogates, exactly like upstream.
  const bytes = new TextEncoder().encode(checkWellFormed(s))
  let out = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return out
}

function checkWellFormed(s: string): string {
  // Mirror encodeURIComponent's URIError on lone surrogates (TextEncoder would silently replace).
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)) {
    throw new URIError('URI malformed')
  }
  return s
}

/** Client-side inverse (FE: decodeURIComponent(escape(line))). Used by tests. */
export function decodeFromWebsockets(s: string): string {
  const bytes = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i)
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

/** Lines + ranges as sent in a joinDoc ack (WebsocketController.joinDoc). */
export function encodeJoinDocPayload(lines: string[], ranges: Ranges, encodeRanges: boolean) {
  const escapedLines = lines.map(encodeForWebsockets)
  const r: Ranges = structuredClone(ranges)
  if (encodeRanges) {
    for (const comment of r.comments || []) {
      if (comment.op.c) comment.op.c = encodeForWebsockets(comment.op.c)
    }
    for (const change of r.changes || []) {
      if (change.op.i) change.op.i = encodeForWebsockets(change.op.i)
      if (change.op.d) change.op.d = encodeForWebsockets(change.op.d)
    }
  }
  return { lines: escapedLines, ranges: r }
}

// ---------------------------------------------------------------------------
// Validation (mirrors real-time Router.js zod schemas; strict objects)
// ---------------------------------------------------------------------------
const OBJECT_ID = /^[0-9a-f]{24}$/
const HEX18 = /^[0-9a-f]{18}$/
const SHA1 = /^[0-9a-f]{40}$/
const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n)
const onlyKeys = (o: object, keys: string[]) => Object.keys(o).every(k => keys.includes(k))
const isPlainObject = (o: unknown): o is Record<string, unknown> => typeof o === 'object' && o !== null && !Array.isArray(o)

export const isObjectId = (s: unknown): s is string => typeof s === 'string' && OBJECT_ID.test(s)

export function validateJoinDocOptions(options: unknown, fromVersion: unknown): string | null {
  if (fromVersion !== undefined && !isInt(fromVersion)) return 'invalid fromVersion'
  if (!isPlainObject(options)) return 'invalid options'
  if (!onlyKeys(options, ['age', 'supportsHistoryOT', 'encodeRanges'])) return 'Unrecognized key in options'
  if (options.age !== undefined && typeof options.age !== 'number') return 'invalid options.age'
  if (options.supportsHistoryOT !== undefined && typeof options.supportsHistoryOT !== 'boolean') return 'invalid options.supportsHistoryOT'
  if (options.encodeRanges !== undefined && typeof options.encodeRanges !== 'boolean') return 'invalid options.encodeRanges'
  return null
}

function validComponent(c: unknown): boolean {
  if (!isPlainObject(c)) return false
  if (!isInt(c.p) || c.p < 0) return false
  if (c.u !== undefined && typeof c.u !== 'boolean') return false
  if (typeof c.i === 'string') return onlyKeys(c, ['i', 'p', 'u'])
  if (typeof c.d === 'string') return onlyKeys(c, ['d', 'p', 'u'])
  if (typeof c.c === 'string') return onlyKeys(c, ['c', 'p', 't', 'u']) && isObjectId(c.t)
  return false
}

/** Returns an error message, or null if the update is valid. history-ot raw ops are rejected (never enabled). */
export function validateUpdate(update: unknown): string | null {
  if (!isPlainObject(update)) return 'invalid update'
  if (!onlyKeys(update, ['doc', 'dupIfSource', 'hash', 'lastV', 'meta', 'op', 'v'])) return 'Unrecognized key in update'
  if (update.doc !== undefined && !isObjectId(update.doc)) return 'invalid update.doc'
  if (update.dupIfSource !== undefined && !(Array.isArray(update.dupIfSource) && update.dupIfSource.every(s => typeof s === 'string')))
    return 'invalid update.dupIfSource'
  if (update.hash !== undefined && !(typeof update.hash === 'string' && SHA1.test(update.hash))) return 'invalid update.hash'
  if (update.lastV !== undefined && typeof update.lastV !== 'number') return 'invalid update.lastV'
  if (update.meta !== undefined) {
    if (!isPlainObject(update.meta) || !onlyKeys(update.meta, ['tc'])) return 'invalid update.meta'
    if (update.meta.tc !== undefined && !(typeof update.meta.tc === 'string' && HEX18.test(update.meta.tc))) return 'invalid update.meta.tc'
  }
  if (!Array.isArray(update.op) || update.op.length < 1 || !update.op.every(validComponent)) return 'invalid update.op'
  if (!isInt(update.v) || update.v < 0) return 'invalid update.v'
  return null
}

export function validateCursor(cursor: unknown): string | null {
  if (!isPlainObject(cursor) || !onlyKeys(cursor, ['row', 'column', 'doc_id'])) return 'invalid cursor'
  if (cursor.row !== undefined && typeof cursor.row !== 'number') return 'invalid row'
  if (cursor.column !== undefined && typeof cursor.column !== 'number') return 'invalid column'
  if (cursor.doc_id != null && !isObjectId(cursor.doc_id)) return 'invalid doc_id'
  return null
}

// ---------------------------------------------------------------------------
// Server transform + apply (sharejs/server/model.js makeOpQueue + ShareJsUpdateManager)
// ---------------------------------------------------------------------------

export type ApplyResult =
  | { kind: 'applied'; update: Update; snapshot: string; lines: string[]; checkHash: boolean; rawSnapshot: string }
  | { kind: 'dup'; update: Update }

/**
 * Transform `update` (at update.v) up to `docVersion` using `previousOps` (the ops with versions
 * [update.v, docVersion), in order) and apply it to `snapshot`. Mutates `update` like upstream.
 * Throws OTError with upstream's message strings.
 */
export function transformAndApply(
  snapshot: string,
  docVersion: number,
  update: Update,
  previousOps: Update[],
): ApplyResult {
  const incomingVersion = update.v
  if (!(update.v >= 0)) throw new OTError('Version missing')
  if (update.v > docVersion) throw new OTError('Op at future version')
  if (update.v + MAX_AGE_OF_OP < docVersion) throw new OTError('Op too old')
  if (!update.meta) update.meta = {}
  update.meta.ts = Date.now()

  if (docVersion - update.v !== previousOps.length) throw new OTError('Internal error')

  for (const oldOp of previousOps) {
    // Dup detection: the client resubmits with the ids it previously used.
    if (oldOp.meta?.source && update.dupIfSource && update.dupIfSource.includes(oldOp.meta.source)) {
      update.dup = true
      return { kind: 'dup', update }
    }
    try {
      update.op = text.transform(update.op, oldOp.op, 'left')
    } catch (e) {
      throw new OTError((e as Error).message)
    }
    update.v++
  }

  let newSnapshot: string
  try {
    newSnapshot = text.apply(snapshot, update.op)
  } catch (e) {
    const msg = (e as Error).message
    if (/^Delete component/.test(msg)) throw new OTError('Delete component does not match')
    throw new OTError(msg)
  }
  if (update.v !== docVersion) throw new OTError('Internal error')
  if (newSnapshot.length > MAX_DOC_LENGTH) throw new OTError('Update takes doc over max doc size')
  // only check hash when present and no other updates have been applied (caller verifies,
  // against the raw new snapshot, with shareJsHash() because WebCrypto is async)
  const checkHash = update.hash != null && incomingVersion === docVersion
  const lines = splitLines(newSnapshot)
  return { kind: 'applied', update, snapshot: lines.join('\n'), lines, checkHash, rawSnapshot: newSnapshot }
}

// ---------------------------------------------------------------------------
// Ranges (RangesManager.applyUpdate / acceptChanges / deleteComment, historyRangesSupport=false)
// ---------------------------------------------------------------------------

export function applyRanges(ranges: Ranges | null | undefined, updates: Update[], newDocLines: string[]) {
  const { changes, comments } = structuredClone(ranges ?? {})
  const tracker = new RangesTracker(changes, comments)
  const historyUpdates: Update[] = []
  for (const update of updates) {
    tracker.track_changes = Boolean(update.meta?.tc)
    if (update.meta?.tc) tracker.setIdSeed(update.meta.tc)
    const historyOps: Op = []
    for (const op of update.op) {
      if (isInsert(op) || isDelete(op)) historyOps.push(op)
      tracker.applyOp(op, { user_id: update.meta?.user_id ?? undefined })
    }
    if (historyOps.length > 0) historyUpdates.push({ ...update, op: historyOps })
  }
  if ((tracker.changes?.length ?? 0) > MAX_CHANGES || (tracker.comments?.length ?? 0) > MAX_COMMENTS) {
    throw new OTError('too many comments or tracked changes')
  }
  tracker.validate(newDocLines.join('\n'))
  const removedChangeIds = Object.keys(tracker.getDirtyState().change.removed)
  return { newRanges: getRanges(tracker), historyUpdates, removedChangeIds }
}

export function getRanges(tracker: { changes: TrackedChange[]; comments: Comment[] }): Ranges {
  const response: Ranges = {}
  if (tracker.changes != null && tracker.changes.length > 0) response.changes = tracker.changes
  if (tracker.comments != null && tracker.comments.length > 0) response.comments = tracker.comments
  // normalise Dates to ISO strings so stored JSON round-trips identically
  return JSON.parse(JSON.stringify(response))
}

export function acceptChanges(ranges: Ranges, changeIds: string[]): Ranges {
  const tracker = new RangesTracker(structuredClone(ranges.changes), structuredClone(ranges.comments))
  tracker.removeChangeIds(changeIds)
  return getRanges(tracker)
}

export function deleteComment(ranges: Ranges, commentId: string): Ranges {
  const tracker = new RangesTracker(structuredClone(ranges.changes), structuredClone(ranges.comments))
  tracker.removeCommentId(commentId)
  return getRanges(tracker)
}

/**
 * Inverse ops that reject tracked changes (port of FE reject-changes.ts): sorted by position
 * descending; inserts are deleted, deletes are re-inserted with the undo flag (u) so the
 * RangesTracker drops the tracked delete.
 */
export function buildRejectOp(ranges: Ranges, changeIds: string[], snapshot: string): Op {
  const tracker = new RangesTracker(structuredClone(ranges.changes), structuredClone(ranges.comments))
  const changes = tracker.getChanges(changeIds)
  changes.sort((a, b) => b.op.p - a.op.p)
  const op: Op = []
  for (const change of changes) {
    if (change.op.i != null) {
      const content = snapshot.slice(change.op.p, change.op.p + change.op.i.length)
      if (content !== change.op.i) throw new OTError('Op to be removed does not match editor text')
      op.push({ p: change.op.p, d: change.op.i })
    } else if (change.op.d != null) {
      op.push({ p: change.op.p, i: change.op.d, u: true })
    }
  }
  return op
}

export const generateIdSeed = () => RangesTracker.generateIdSeed()

/** Permission needed for an update (WebsocketController._assertClientCanApplyShareJsUpdate). */
export function requiredPermission(update: Update): 'view' | 'review' | 'edit' {
  if (update.op.every(op => isComment(op))) return 'view'
  if (update.meta?.tc) return 'review'
  return 'edit'
}

/** ShareJsUpdateManager._computeHash: sha1('blob ' + UTF-16 length + '\0' + UTF-8 content). */
export async function shareJsHash(content: string): Promise<string> {
  const body = new TextEncoder().encode(content)
  const header = new TextEncoder().encode('blob ' + content.length + '\x00')
  const buf = new Uint8Array(header.length + body.length)
  buf.set(header)
  buf.set(body, header.length)
  const d = await crypto.subtle.digest('SHA-1', buf)
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('')
}
