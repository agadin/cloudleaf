/**
 * Translate applied sharejs updates into overleaf-editor-core RawChange JSON.
 * Port of project-history UpdateTranslator._convertToChange + OperationsBuilder +
 * OperationsCompressor, specialised to historyRangesSupport=false (the CE default):
 * only insert/delete components reach history, meta.tc is dropped (no tracking props),
 * comment ops are skipped. Copyright Overleaf (AGPL-3.0) for the ported logic.
 *
 * TextOperation below is a minimal untracked subset of overleaf-editor-core's
 * lib/operation/text_operation.js (retain/insert/remove/compose with the same normalisation),
 * so the emitted JSON equals what Change.fromRaw(...).toRaw() would produce upstream.
 */
import type { Update } from './ot'
import { isInsert, isDelete } from './ot'

/** Shallow JSON-ish types: RPC-serialisable (unlike `unknown`) and not recursive (keeps RPC stub typing finite). */
export type Scalar = string | number | boolean | null
export type Origin = { kind: string; [k: string]: Scalar | undefined }

export type RawScanOp = number | string // >0 retain, string insert, <0 remove
export interface RawEditFileOperation { pathname: string; textOperation: RawScanOp[]; contentHash?: string }
export interface RawAddFileOperation { pathname: string; file: { hash: string; stringLength?: number; rangesHash?: string; byteLength?: number; metadata?: Record<string, Scalar> } }
export interface RawMoveFileOperation { pathname: string; newPathname: string }
export type RawOperation = RawEditFileOperation | RawAddFileOperation | RawMoveFileOperation

export interface RawChange {
  operations: RawOperation[]
  timestamp: string
  authors: (number | null)[]
  v2Authors?: (string | null)[]
  origin?: Origin
  projectVersion?: string
  v2DocVersions?: Record<string, { pathname: string; v: number }>
}

type ScanOp = { t: 'r'; n: number } | { t: 'i'; s: string } | { t: 'd'; n: number }

export class TextOperation {
  ops: ScanOp[] = []
  baseLength = 0
  targetLength = 0

  retain(n: number) {
    if (n === 0) return this
    if (!(Number.isInteger(n) && n >= 0)) throw new Error('retain expects an integer or a retain object')
    this.baseLength += n
    this.targetLength += n
    const last = this.ops[this.ops.length - 1]
    if (last?.t === 'r') last.n += n
    else this.ops.push({ t: 'r', n })
    return this
  }

  insert(s: string) {
    if (s === '') return this
    this.targetLength += s.length
    const ops = this.ops
    const last = ops[ops.length - 1]
    if (last?.t === 'i') last.s += s
    else if (last?.t === 'd') {
      // insert always comes before an adjacent remove
      const prev = ops[ops.length - 2]
      if (prev?.t === 'i') prev.s += s
      else {
        ops[ops.length] = last
        ops[ops.length - 2] = { t: 'i', s }
      }
    } else ops.push({ t: 'i', s })
    return this
  }

  remove(n: number) {
    if (n === 0) return this
    if (n < 0) n = -n
    this.baseLength += n
    const last = this.ops[this.ops.length - 1]
    if (last?.t === 'd') last.n += n
    else this.ops.push({ t: 'd', n })
    return this
  }

  compose(other: TextOperation): TextOperation {
    if (this.targetLength !== other.baseLength) {
      throw new Error('The base length of the second operation has to be the target length of the first operation')
    }
    const out = new TextOperation()
    const ops1 = this.ops.map(o => ({ ...o }))
    const ops2 = other.ops.map(o => ({ ...o }))
    let i1 = 0
    let i2 = 0
    let op1: ScanOp | undefined = ops1[i1++]
    let op2: ScanOp | undefined = ops2[i2++]
    for (;;) {
      if (op1 === undefined && op2 === undefined) break
      if (op1?.t === 'd') {
        out.remove(op1.n)
        op1 = ops1[i1++]
        continue
      }
      if (op2?.t === 'i') {
        out.insert(op2.s)
        op2 = ops2[i2++]
        continue
      }
      if (op1 === undefined) throw new Error('Cannot compose operations: first operation is too short.')
      if (op2 === undefined) throw new Error('Cannot compose operations: first operation is too long.')
      if (op1.t === 'r' && op2.t === 'r') {
        if (op1.n > op2.n) {
          out.retain(op2.n)
          op1 = { t: 'r', n: op1.n - op2.n }
          op2 = ops2[i2++]
        } else if (op1.n === op2.n) {
          out.retain(op1.n)
          op1 = ops1[i1++]
          op2 = ops2[i2++]
        } else {
          out.retain(op1.n)
          op2 = { t: 'r', n: op2.n - op1.n }
          op1 = ops1[i1++]
        }
      } else if (op1.t === 'i' && op2.t === 'd') {
        if (op1.s.length > op2.n) {
          op1 = { t: 'i', s: op1.s.slice(op2.n) }
          op2 = ops2[i2++]
        } else if (op1.s.length === op2.n) {
          op1 = ops1[i1++]
          op2 = ops2[i2++]
        } else {
          op2 = { t: 'd', n: op2.n - op1.s.length }
          op1 = ops1[i1++]
        }
      } else if (op1.t === 'i' && op2.t === 'r') {
        if (op1.s.length > op2.n) {
          out.insert(op1.s.slice(0, op2.n))
          op1 = { t: 'i', s: op1.s.slice(op2.n) }
          op2 = ops2[i2++]
        } else if (op1.s.length === op2.n) {
          out.insert(op1.s)
          op1 = ops1[i1++]
          op2 = ops2[i2++]
        } else {
          out.insert(op1.s)
          op2 = { t: 'r', n: op2.n - op1.s.length }
          op1 = ops1[i1++]
        }
      } else if (op1.t === 'r' && op2.t === 'd') {
        if (op1.n > op2.n) {
          out.remove(op2.n)
          op1 = { t: 'r', n: op1.n - op2.n }
          op2 = ops2[i2++]
        } else if (op1.n === op2.n) {
          out.remove(op2.n)
          op1 = ops1[i1++]
          op2 = ops2[i2++]
        } else {
          out.remove(op1.n)
          op2 = { t: 'd', n: op2.n - op1.n }
          op1 = ops1[i1++]
        }
      } else {
        throw new Error('This should not happen')
      }
    }
    return out
  }

  apply(s: string): string {
    if (s.length !== this.baseLength) throw new Error("The operation's base length must be equal to the string's length.")
    let out = ''
    let pos = 0
    for (const op of this.ops) {
      if (op.t === 'r') {
        out += s.slice(pos, pos + op.n)
        pos += op.n
      } else if (op.t === 'i') out += op.s
      else pos += op.n
    }
    return out
  }

  toJSON(): RawScanOp[] {
    return this.ops.map(o => (o.t === 'r' ? o.n : o.t === 'i' ? o.s : -o.n))
  }

  static fromJSON(raw: RawScanOp[]): TextOperation {
    const op = new TextOperation()
    for (const r of raw) {
      if (typeof r === 'string') op.insert(r)
      else if (r > 0) op.retain(r)
      else op.remove(-r)
    }
    return op
  }
}

/** project-history _convertPathname */
export function convertPathname(pathname: string): string {
  return pathname
    .replace(/^\//, '')
    .replace(/\\/g, '_')
    .replace(/\*/g, '__ASTERISK__')
    .replace(/^ /, '__SPACE__')
    .replace(/\/ /g, '/__SPACE__')
}

/** Port of OperationsBuilder (untracked) producing TextOperations for one sharejs update. */
class OperationsBuilder {
  operations: { pathname: string; op: TextOperation }[] = []
  textOperation = new TextOperation()
  cursor = 0
  constructor(public docLength: number, public pathname: string) {}

  addOp(op: Update['op'][number]) {
    const pos = Math.min(op.p, this.docLength)
    if (!isInsert(op) && !isDelete(op)) return // comments never reach history without historyRangesSupport
    if (pos < this.cursor) this.commitTextOperation()
    if (pos > this.cursor) this.retain(pos - this.cursor)
    if (isInsert(op)) this.insert(op.i)
    if (isDelete(op)) this.delete(op.d.length)
  }
  retain(n: number) {
    if (n === 0) return
    this.textOperation.retain(n)
    this.cursor += n
  }
  insert(s: string) {
    this.textOperation.insert(s)
    this.cursor += s.length
    this.docLength += s.length
  }
  delete(n: number) {
    this.textOperation.remove(n)
    this.docLength -= n
  }
  commitTextOperation() {
    if (this.textOperation.ops.length > 0 && this.cursor < this.docLength) this.retain(this.docLength - this.cursor)
    if (this.textOperation.ops.length > 0) {
      this.operations.push({ pathname: this.pathname, op: this.textOperation })
      this.textOperation = new TextOperation()
    }
    this.cursor = 0
  }
  finish() {
    this.commitTextOperation()
    return this.operations
  }
}

/**
 * Convert one applied text update (already reduced to i/d ops by applyRanges' historyUpdates)
 * into a RawChange. `docLength` = length of the doc text before the update.
 */
export function textUpdateToChange(update: Update, docId: string, pathname: string, docLength: number): RawChange | null {
  const path = convertPathname(pathname)
  const builder = new OperationsBuilder(docLength, path)
  for (const op of update.op) builder.addOp(op)
  const ops = builder.finish()
  if (ops.length === 0) return null
  // OperationsCompressor.compressOperations: compose consecutive edits of the same file
  const compressed: { pathname: string; op: TextOperation }[] = []
  let current = ops[0]!
  for (let k = 1; k < ops.length; k++) {
    const next = ops[k]!
    if (next.pathname === current.pathname) current = { pathname: current.pathname, op: current.op.compose(next.op) }
    else {
      compressed.push(current)
      current = next
    }
  }
  compressed.push(current)

  const userId = update.meta?.user_id
  const raw: RawChange = {
    operations: compressed.map(o => ({ pathname: o.pathname, textOperation: o.op.toJSON() })),
    timestamp: new Date(update.meta?.ts ?? Date.now()).toISOString(),
    authors: [],
    v2Authors: userId === 'anonymous-user' ? [null] : userId ? [userId] : [],
  }
  if (update.meta?.origin) raw.origin = update.meta.origin
  else if (update.meta?.type === 'external' && update.meta.source) raw.origin = { kind: update.meta.source }
  raw.v2DocVersions = { [docId]: { pathname: path, v: update.v } }
  return raw
}

/** Change recording a new doc (add-file with lazy content hash). */
export function addDocChange(pathname: string, hash: string, stringLength: number, userId: string | null, ts = Date.now(), origin?: Origin): RawChange {
  const raw: RawChange = {
    operations: [{ pathname: convertPathname(pathname), file: { hash, stringLength } }],
    timestamp: new Date(ts).toISOString(),
    authors: [],
    v2Authors: userId ? [userId] : [],
  }
  if (origin) raw.origin = origin
  return raw
}

/** Change recording a doc removal (rename to ''). */
export function removeDocChange(pathname: string, userId: string | null, ts = Date.now()): RawChange {
  return {
    operations: [{ pathname: convertPathname(pathname), newPathname: '' }],
    timestamp: new Date(ts).toISOString(),
    authors: [],
    v2Authors: userId ? [userId] : [],
  }
}
