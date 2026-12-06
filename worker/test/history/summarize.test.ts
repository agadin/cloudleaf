/**
 * SummarizedUpdatesManager fixtures, ported from upstream
 * services/project-history/test/unit/js/SummarizedUpdatesManager/SummarizedUpdatesManagerTests.js
 * (ChunkTranslator/HistoryStoreManager mocked exactly as upstream does).
 */
import { describe, expect, it } from 'vitest'
import { getSummarizedProjectUpdates, type ChunkSource } from '../../src/history/summarize'
import type { SummarizedUpdate } from '../../src/history/chunk-translator'
import type { LoadedChunk } from '../../src/history/store'

const LATER = 1000000

function makeUpdate(o: { pathnames?: string[]; users?: any[]; projectOps?: any[]; startTs?: number; endTs?: number; v?: number; origin?: any } = {}): SummarizedUpdate {
  const { pathnames = ['main.tex'], users = ['user1'], projectOps = [], startTs = 0, endTs = startTs + 10, v = 1, origin } = o
  const update: any = { pathnames, project_ops: projectOps, meta: { users, start_ts: startTs, end_ts: endTs }, v }
  if (origin) update.meta.origin = origin
  return update
}
function makeSummary(o: { pathnames?: string[]; users?: any[]; startTs?: number; endTs?: number; fromV?: number; toV?: number; labels?: any[]; projectOps?: any[]; origin?: any } = {}) {
  const { pathnames = ['main.tex'], users = ['user1'], startTs = 0, endTs = startTs + 10, fromV = 1, toV = fromV + 1, labels = [], projectOps = [], origin } = o
  const summary: any = { pathnames: new Set(pathnames), meta: { users, start_ts: startTs, end_ts: endTs }, fromV, toV, labels, project_ops: projectOps }
  if (origin) summary.meta.origin = origin
  return summary
}

/** setupChunks: chunk i is found by any of its updates' versions; the last one is the most recent chunk. */
function setupChunks(updatesByChunk: SummarizedUpdate[][]) {
  const chunks: Array<{ chunk: LoadedChunk; updates: SummarizedUpdate[] }> = []
  const byVersion = new Map<number, LoadedChunk>()
  let startVersion = 0
  for (const updates of updatesByChunk) {
    const chunk: LoadedChunk = { startVersion, snapshot: { files: {} }, changes: [] }
    for (const u of updates) {
      byVersion.set(u.v, chunk)
      startVersion = u.v
    }
    chunks.push({ chunk, updates })
  }
  const source: ChunkSource = {
    version: async () => Number.MAX_SAFE_INTEGER,
    latestChunk: async () => chunks[chunks.length - 1]!.chunk,
    chunkAtVersion: async v => {
      const c = byVersion.get(v)
      if (!c) throw new Error(`no chunk at ${v}`)
      return c
    },
  }
  const translate = (chunk: LoadedChunk) => structuredClone(chunks.find(c => c.chunk === chunk)!.updates)
  return { source, translate }
}

async function expectSummaries(updatesByChunk: SummarizedUpdate[][], options: any, expected: any[], labels: any[] = []) {
  const { source, translate } = setupChunks(updatesByChunk)
  const { updates } = await getSummarizedProjectUpdates(source, labels, options, translate)
  for (const s of updates) s.meta.users.sort()
  for (const s of expected) s.meta.users.sort()
  expect(updates).toEqual(expected)
}

describe('SummarizedUpdatesManager (upstream fixtures)', () => {
  it('single empty chunk', () => expectSummaries([[]], {}, []))
  it('single non-empty chunk', () => expectSummaries([[makeUpdate()]], {}, [makeSummary()]))

  const twoChunks = () => [[makeUpdate({ startTs: 0, v: 1 })], [makeUpdate({ startTs: LATER, v: 2 })]]
  it('multiple chunks, many summaries', () =>
    expectSummaries(twoChunks(), {}, [makeSummary({ startTs: LATER, fromV: 2 }), makeSummary({ startTs: 0, fromV: 1 })]))
  it('multiple chunks, single summary', () => expectSummaries(twoChunks(), { min_count: 1 }, [makeSummary({ startTs: LATER, fromV: 2 })]))

  it('stops after 5 chunks', () => {
    const chunks = []
    for (let v = 1; v <= 10; v++) chunks.push([makeUpdate({ startTs: v * 100, v })])
    return expectSummaries(chunks, {}, [makeSummary({ startTs: 600, endTs: 1010, fromV: 6, toV: 11 })])
  })

  describe('before a specific version', () => {
    const build = () => {
      const chunk1 = []
      for (let v = 1; v <= 5; v++) chunk1.push(makeUpdate({ startTs: v * 100, v }))
      for (let v = 6; v <= 10; v++) chunk1.push(makeUpdate({ startTs: LATER + v * 100, v }))
      const chunk2 = []
      for (let v = 11; v <= 15; v++) chunk2.push(makeUpdate({ startTs: LATER + v * 100, v }))
      return [chunk1, chunk2]
    }
    it('single chunk if sufficient', () =>
      expectSummaries(build(), { before: 14, min_count: 1 }, [makeSummary({ startTs: LATER + 1100, endTs: LATER + 1310, fromV: 11, toV: 14 })]))
    it('many chunks otherwise', () =>
      expectSummaries(build(), { before: 14, min_count: 2 }, [
        makeSummary({ startTs: LATER + 600, endTs: LATER + 1310, fromV: 6, toV: 14 }),
        makeSummary({ startTs: 100, endTs: 510, fromV: 1, toV: 6 }),
      ]))
  })

  it('merges updates close in time', () =>
    expectSummaries([[makeUpdate({ users: ['user1'], startTs: 0, v: 4 }), makeUpdate({ users: ['user2'], startTs: 20, v: 5 })]], {}, [
      makeSummary({ users: ['user1', 'user2'], startTs: 0, endTs: 30, fromV: 4, toV: 6 }),
    ]))
  it('does not merge updates far apart', () =>
    expectSummaries([[makeUpdate({ users: ['user1'], startTs: 100, v: 4 }), makeUpdate({ users: ['user2'], startTs: LATER, v: 5 })]], {}, [
      makeSummary({ users: ['user2'], startTs: LATER, endTs: LATER + 10, fromV: 5, toV: 6 }),
      makeSummary({ users: ['user1'], startTs: 100, endTs: 110, fromV: 4, toV: 5 }),
    ]))
  it('merges mergeable updates in different chunks', () =>
    expectSummaries(
      [
        [makeUpdate({ pathnames: ['main.tex'], users: ['user1'], startTs: 10, v: 4 }), makeUpdate({ pathnames: ['main.tex'], users: ['user2'], startTs: 30, v: 5 })],
        [makeUpdate({ pathnames: ['chapter.tex'], users: ['user1'], startTs: 40, v: 6 }), makeUpdate({ pathnames: ['chapter.tex'], users: ['user1'], startTs: 50, v: 7 })],
      ],
      {},
      [makeSummary({ pathnames: ['main.tex', 'chapter.tex'], users: ['user1', 'user2'], startTs: 10, endTs: 60, fromV: 4, toV: 8 })],
    ))
  it('null users after regular users', () =>
    expectSummaries([[makeUpdate({ users: ['user1'], startTs: 0, v: 4 }), makeUpdate({ users: [null], startTs: 20, v: 5 })]], {}, [
      makeSummary({ users: [null, 'user1'], startTs: 0, endTs: 30, fromV: 4, toV: 6 }),
    ]))
  it('multiple null users merge', () =>
    expectSummaries(
      [[makeUpdate({ users: ['user1'], startTs: 10, v: 4 }), makeUpdate({ users: [null], startTs: 20, v: 5 }), makeUpdate({ users: [null], startTs: 70, v: 6 })]],
      {},
      [makeSummary({ users: [null, 'user1'], startTs: 10, endTs: 80, fromV: 4, toV: 7 })],
    ))
  it('dedupes v1 users', () =>
    expectSummaries([[makeUpdate({ users: [{ id: 'user1' }], startTs: 0, v: 4 }), makeUpdate({ users: [{ id: 'user1' }], startTs: 20, v: 5 })]], {}, [
      makeSummary({ users: [{ id: 'user1' }], startTs: 0, endTs: 30, fromV: 4, toV: 6 }),
    ]))
  it('dedupes mixed v1/v2 users with the same id', () =>
    expectSummaries([[makeUpdate({ users: ['user1'], startTs: 0, v: 4 }), makeUpdate({ users: [{ id: 'user1' }], startTs: 20, v: 5 })]], {}, [
      makeSummary({ users: [{ id: 'user1' }], startTs: 0, endTs: 30, fromV: 4, toV: 6 }),
    ]))
  it('merges project ops', () =>
    expectSummaries(
      [
        [
          makeUpdate({ pathnames: [], projectOps: [{ rename: { pathname: 'C.tex', newPathname: 'D.tex' } }], users: ['user2'], startTs: 0, v: 4 }),
          makeUpdate({ pathnames: [], projectOps: [{ rename: { pathname: 'A.tex', newPathname: 'B.tex' } }], users: ['user1'], startTs: 20, v: 5 }),
        ],
      ],
      {},
      [
        makeSummary({
          pathnames: [],
          projectOps: [
            { atV: 5, rename: { pathname: 'A.tex', newPathname: 'B.tex' } },
            { atV: 4, rename: { pathname: 'C.tex', newPathname: 'D.tex' } },
          ],
          users: ['user1', 'user2'],
          startTs: 0,
          endTs: 30,
          fromV: 4,
          toV: 6,
        }),
      ],
    ))
  it('keeps project ops and doc ops separate', () =>
    expectSummaries(
      [
        [
          makeUpdate({ pathnames: ['main.tex'], users: ['user1'], startTs: 0, v: 4 }),
          makeUpdate({ pathnames: [], users: ['user2'], projectOps: [{ rename: { pathname: 'A.tex', newPathname: 'B.tex' } }], startTs: 20, v: 5 }),
          makeUpdate({ pathnames: ['chapter.tex'], users: ['user2'], startTs: 40, v: 6 }),
        ],
      ],
      {},
      [
        makeSummary({ pathnames: ['chapter.tex'], users: ['user2'], startTs: 40, fromV: 6 }),
        makeSummary({ pathnames: [], users: ['user2'], projectOps: [{ atV: 5, rename: { pathname: 'A.tex', newPathname: 'B.tex' } }], startTs: 20, fromV: 5 }),
        makeSummary({ pathnames: ['main.tex'], users: ['user1'], startTs: 0, fromV: 4 }),
      ],
    ))
  it('splits at labels', () => {
    const label = { id: 'mock-id', comment: 'an example comment', version: 5 }
    return expectSummaries(
      [[makeUpdate({ startTs: 0, v: 3 }), makeUpdate({ startTs: 20, v: 4 }), makeUpdate({ startTs: 40, v: 5 }), makeUpdate({ startTs: 60, v: 6 })]],
      {},
      [makeSummary({ startTs: 40, endTs: 70, fromV: 5, toV: 7 }), makeSummary({ startTs: 0, endTs: 30, fromV: 3, toV: 5, labels: [label] })],
      [label],
    )
  })
  it('splits where an origin appears or disappears', () =>
    expectSummaries(
      [
        [
          makeUpdate({ startTs: 0, v: 1 }),
          makeUpdate({ startTs: 10, v: 2 }),
          makeUpdate({ startTs: 20, v: 3, origin: { kind: 'history-resync' } }),
          makeUpdate({ startTs: 30, v: 4, origin: { kind: 'history-resync' } }),
          makeUpdate({ startTs: 40, v: 5 }),
          makeUpdate({ startTs: 50, v: 6 }),
        ],
      ],
      {},
      [
        makeSummary({ startTs: 40, endTs: 60, fromV: 5, toV: 7 }),
        makeSummary({ startTs: 20, endTs: 40, fromV: 3, toV: 5, origin: { kind: 'history-resync' } }),
        makeSummary({ startTs: 0, endTs: 20, fromV: 1, toV: 3 }),
      ],
    ))
  it('splits when the origin kind changes', () =>
    expectSummaries(
      [
        [
          makeUpdate({ startTs: 0, v: 1, origin: { kind: 'origin-a' } }),
          makeUpdate({ startTs: 10, v: 2, origin: { kind: 'origin-a' } }),
          makeUpdate({ startTs: 20, v: 3, origin: { kind: 'origin-b' } }),
          makeUpdate({ startTs: 30, v: 4, origin: { kind: 'origin-b' } }),
        ],
      ],
      {},
      [
        makeSummary({ startTs: 20, endTs: 40, fromV: 3, toV: 5, origin: { kind: 'origin-b' } }),
        makeSummary({ startTs: 0, endTs: 20, fromV: 1, toV: 3, origin: { kind: 'origin-a' } }),
      ],
    ))
  it('skips empty updates', () =>
    expectSummaries(
      [
        [
          makeUpdate({ startTs: 0, v: 1, pathnames: ['main.tex'] }),
          makeUpdate({ startTs: 10, v: 2, pathnames: [] }),
          makeUpdate({ startTs: 20, v: 3, pathnames: ['main.tex'] }),
          makeUpdate({ startTs: 30, v: 4, pathnames: [] }),
          makeUpdate({ startTs: 40, v: 5, pathnames: [] }),
        ],
        [
          makeUpdate({ startTs: 50, v: 6, pathnames: [] }),
          makeUpdate({ startTs: LATER, v: 7, pathnames: [] }),
          makeUpdate({ startTs: LATER + 10, v: 8, pathnames: ['main.tex'] }),
          makeUpdate({ startTs: LATER + 20, v: 9, pathnames: ['main.tex'] }),
          makeUpdate({ startTs: LATER + 30, v: 10, pathnames: [] }),
        ],
      ],
      {},
      [makeSummary({ startTs: LATER + 10, endTs: LATER + 30, fromV: 8, toV: 11 }), makeSummary({ startTs: 0, endTs: 30, fromV: 1, toV: 8 })],
    ))
  it('merges history-resync creates and edits', () =>
    expectSummaries(
      [
        [
          makeUpdate({ startTs: 0, v: 1, origin: { kind: 'history-resync' }, projectOps: [{ add: { pathname: 'file1.tex' } }], pathnames: [] }),
          makeUpdate({ startTs: 20, v: 2, origin: { kind: 'history-resync' }, projectOps: [{ add: { pathname: 'file2.tex' } }, { add: { pathname: 'file3.tex' } }], pathnames: [] }),
          makeUpdate({ startTs: 40, v: 3, origin: { kind: 'history-resync' }, projectOps: [{ add: { pathname: 'file4.tex' } }], pathnames: [] }),
          makeUpdate({ startTs: 60, v: 4, origin: { kind: 'history-resync' }, projectOps: [], pathnames: ['file1.tex', 'file2.tex', 'file5.tex'] }),
          makeUpdate({ startTs: 80, v: 5, origin: { kind: 'history-resync' }, projectOps: [], pathnames: ['file4.tex'] }),
          makeUpdate({ startTs: 100, v: 6, pathnames: ['file1.tex'] }),
        ],
      ],
      {},
      [
        makeSummary({ startTs: 100, endTs: 110, fromV: 6, toV: 7, pathnames: ['file1.tex'] }),
        makeSummary({
          startTs: 0,
          endTs: 90,
          fromV: 1,
          toV: 6,
          origin: { kind: 'history-resync' },
          pathnames: ['file5.tex'],
          projectOps: [
            { add: { pathname: 'file4.tex' }, atV: 3 },
            { add: { pathname: 'file2.tex' }, atV: 2 },
            { add: { pathname: 'file3.tex' }, atV: 2 },
            { add: { pathname: 'file1.tex' }, atV: 1 },
          ],
        }),
      ],
    ))
})
