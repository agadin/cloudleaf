/**
 * Differential test: random concurrent op sequences through Cloudleaf's server pipeline
 * (vendored ESM sharejs text + transformAndApply) vs upstream's CommonJS sharejs text type
 * driven exactly like sharejs/server/model.js. Upstream files are loaded read-only as data.
 */
import { describe, expect, it } from 'vitest'
import ourText from '../../src/project-do/vendor/sharejs-text.js'
import type { Op } from '../../src/project-do/vendor/sharejs-text'
import { transformAndApply, type Update } from '../../src/project-do/ot'

type TextType = typeof ourText
const nodeModule = 'node:module'
const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as { createRequire: (u: string) => (id: string) => unknown }
const require = createRequire(import.meta.url)
const upstreamText = require('../../../upstream/overleaf-cep/services/document-updater/app/js/sharejs/types/text.js') as TextType

// deterministic PRNG
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
}
const ALPHABET = 'ab c\n😀é'

function randomOp(r: () => number, doc: string, tid: string): Op {
  const op: Op = []
  let snap = doc
  const n = 1 + Math.floor(r() * 3)
  for (let k = 0; k < n; k++) {
    const kind = r()
    const p = Math.floor(r() * (snap.length + 1))
    if (kind < 0.5 || snap.length === 0) {
      let s = ''
      const len = 1 + Math.floor(r() * 4)
      for (let i = 0; i < len; i++) s += ALPHABET[Math.floor(r() * ALPHABET.length)]
      op.push({ p, i: s })
      snap = snap.slice(0, p) + s + snap.slice(p)
    } else if (kind < 0.9) {
      const len = Math.min(snap.length - p, 1 + Math.floor(r() * 5))
      if (len <= 0) continue
      const d = snap.slice(p, p + len)
      op.push({ p, d })
      snap = snap.slice(0, p) + snap.slice(p + len)
    } else {
      const len = Math.min(snap.length - p, 1 + Math.floor(r() * 4))
      if (len <= 0) continue
      op.push({ p, c: snap.slice(p, p + len), t: tid })
    }
  }
  return op.length ? op : [{ p: 0, i: 'z' }]
}

/** upstream model.js: transform incoming against [v, doc.v) with side 'left', then apply */
function upstreamServerApply(snapshot: string, log: Op[], opData: { op: Op; v: number }) {
  let op = opData.op
  let v = opData.v
  for (const old of log.slice(v)) {
    op = upstreamText.transform(op, old, 'left')
    v++
  }
  return { op, v, snapshot: upstreamText.apply(snapshot, op) }
}

describe('differential: server transform vs upstream sharejs text type', () => {
  it('vendored text type is behaviourally identical to upstream on random op pairs', () => {
    const r = rng(42)
    for (let iter = 0; iter < 3000; iter++) {
      const base = 'hello wörld 😀\nsecond line'.slice(0, Math.floor(r() * 26))
      const a = randomOp(r, base, '0123456789abcdef01234567')
      const b = randomOp(r, base, '0123456789abcdef01234567')
      let ours: unknown, theirs: unknown
      try {
        ours = [ourText.transform(structuredClone(a), structuredClone(b), 'left'), ourText.transform(structuredClone(a), structuredClone(b), 'right'), ourText.transformX(structuredClone(a), structuredClone(b))]
      } catch (e) {
        ours = (e as Error).message
      }
      try {
        theirs = [upstreamText.transform(structuredClone(a), structuredClone(b), 'left'), upstreamText.transform(structuredClone(a), structuredClone(b), 'right'), upstreamText.transformX(structuredClone(a), structuredClone(b))]
      } catch (e) {
        theirs = (e as Error).message
      }
      expect(ours).toEqual(theirs)
      expect(ourText.apply(base, a)).toBe(upstreamText.apply(base, a))
    }
  })

  it('random multi-client histories: same server results and all clients converge', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed)
      let ourSnap = 'The quick brown fox\njumps over the lazy dog'
      let upSnap = ourSnap
      const ourLog: Update[] = []
      const upLog: Op[] = []
      // clients each hold a stale view at some version and submit ops against it
      for (let step = 0; step < 40; step++) {
        const v = Math.max(0, ourLog.length - Math.floor(r() * 6))
        // reconstruct the client's snapshot at version v by replaying
        let snapAtV = 'The quick brown fox\njumps over the lazy dog'
        for (const u of upLog.slice(0, v)) snapAtV = upstreamText.apply(snapAtV, u)
        const op = randomOp(r, snapAtV, '0123456789abcdef01234567')

        const up = upstreamServerApply(upSnap, upLog, { op: structuredClone(op), v })
        const update: Update = { doc: 'd', op: structuredClone(op), v, meta: { source: `c${step}` } }
        const res = transformAndApply(ourSnap, ourLog.length, update, ourLog.slice(v))
        expect(res.kind).toBe('applied')
        if (res.kind !== 'applied') return
        expect(res.update.op).toEqual(up.op)
        expect(res.update.v).toBe(up.v)
        // our pipeline normalises line endings exactly like upstream's lines round-trip
        expect(res.snapshot).toBe(up.snapshot.split(/\r\n|\n|\r/).join('\n'))
        ourSnap = res.snapshot
        upSnap = up.snapshot
        ourLog.push(res.update)
        upLog.push(up.op)

        // client convergence: a client at version v with this op inflight that receives the
        // intervening server ops (transformX like the FE) ends at the server snapshot
        let client = upstreamText.apply(snapAtV, op)
        let inflight = op
        for (const old of upLog.slice(v, upLog.length - 1)) {
          const [inf2, old2] = upstreamText.transformX(inflight, old)
          inflight = inf2
          client = upstreamText.apply(client, old2)
        }
        expect(client).toBe(upSnap)
      }
    }
  })

  it('dupIfSource short-circuits exactly at the first matching source', () => {
    const log: Update[] = [
      { op: [{ p: 0, i: 'a' }], v: 0, meta: { source: 'P.x' } },
      { op: [{ p: 0, i: 'b' }], v: 1, meta: { source: 'P.y' } },
    ]
    const res = transformAndApply('ba', 2, { op: [{ p: 0, i: 'b' }], v: 1, dupIfSource: ['P.y'] }, log.slice(1))
    expect(res).toMatchObject({ kind: 'dup', update: { v: 1, dup: true } })
    expect(() => transformAndApply('ba', 2, { op: [{ p: 0, i: 'q' }], v: 2 + 1 }, [])).toThrow('Op at future version')
    expect(() => transformAndApply('ba', 100, { op: [{ p: 0, i: 'q' }], v: 19 }, [])).toThrow('Op too old')
    expect(() => transformAndApply('ba', 2, { op: [{ p: 0, i: 'q' }], v: 0 }, log.slice(1))).toThrow('Internal error')
  })
})
