/** DiffGenerator cases ported from upstream services/project-history/test/unit/js/DiffGenerator/DiffGeneratorTests.js */
import { describe, expect, it } from 'vitest'
import { applyUpdateToDiff, buildDiff, compressDiff, ConsistencyError } from '../../src/history/diff'

const ts = Date.now()
const meta: any = { start_ts: ts, end_ts: ts, user_id: 'mock-user-id' }
const u1 = 'mock-user-id'
const u2 = 'mock-user-id-2'
const apply = (diff: any[], op: any[]) => applyUpdateToDiff(diff, { op, meta, v: 0 } as any)

describe('compressDiff', () => {
  it('merges adjacent inserts of the same user with min/max timestamps', () => {
    expect(compressDiff([{ i: 'foo', meta: { start_ts: 10, end_ts: 20, users: [u1] } }, { i: 'bar', meta: { start_ts: 5, end_ts: 15, users: [u1] } }])).toEqual([
      { i: 'foobar', meta: { start_ts: 5, end_ts: 20, users: [u1] } },
    ])
  })
  it('leaves inserts of different users', () => {
    const input = [{ i: 'foo', meta: { start_ts: 10, end_ts: 20, users: [u1] } }, { i: 'bar', meta: { start_ts: 5, end_ts: 15, users: [u2] } }]
    expect(compressDiff(structuredClone(input))).toEqual(input)
  })
  it('merges adjacent deletes of the same user', () => {
    expect(compressDiff([{ d: 'foo', meta: { start_ts: 10, end_ts: 20, users: [u1] } }, { d: 'bar', meta: { start_ts: 5, end_ts: 15, users: [u1] } }])).toEqual([
      { d: 'foobar', meta: { start_ts: 5, end_ts: 20, users: [u1] } },
    ])
  })
  it('history resync: keeps only inserts, as unchanged text', () => {
    expect(
      compressDiff([
        { u: 'untracked text' },
        { i: 'inserted anonymously', meta: { origin: { kind: 'history-resync' } } as any },
        { d: 'deleted anonymously', meta: { origin: { kind: 'history-resync' } } as any },
      ]),
    ).toEqual([{ u: 'untracked text' }, { u: 'inserted anonymously' }])
  })
})

describe('applyUpdateToDiff', () => {
  it('inserts into (u)nchanged text: middle/start/end', () => {
    expect(apply([{ u: 'foobar' }], [{ p: 3, i: 'baz' }])).toEqual([{ u: 'foo' }, { i: 'baz', meta }, { u: 'bar' }])
    expect(apply([{ u: 'foobar' }], [{ p: 0, i: 'baz' }])).toEqual([{ i: 'baz', meta }, { u: 'foobar' }])
    expect(apply([{ u: 'foobar' }], [{ p: 6, i: 'baz' }])).toEqual([{ u: 'foobar' }, { i: 'baz', meta }])
  })
  it('inserts into (i)nserted text and skips deletes in the running length', () => {
    expect(apply([{ i: 'foobar', meta }], [{ p: 3, i: 'baz' }])).toEqual([{ i: 'foo', meta }, { i: 'baz', meta }, { i: 'bar', meta }])
    expect(apply([{ d: 'deleted', meta }, { u: 'foobar' }], [{ p: 3, i: 'baz' }])).toEqual([{ d: 'deleted', meta }, { u: 'foo' }, { i: 'baz', meta }, { u: 'bar' }])
  })
  it('deletes unchanged text', () => {
    expect(apply([{ u: 'foobazbar' }], [{ p: 3, d: 'baz' }])).toEqual([{ u: 'foo' }, { d: 'baz', meta }, { u: 'bar' }])
    expect(apply([{ u: 'foobazbar' }], [{ p: 0, d: 'foo' }])).toEqual([{ d: 'foo', meta }, { u: 'bazbar' }])
    expect(apply([{ u: 'foobazbar' }], [{ p: 6, d: 'bar' }])).toEqual([{ u: 'foobaz' }, { d: 'bar', meta }])
    expect(apply([{ u: 'foo' }, { u: 'baz' }, { u: 'bar' }], [{ p: 2, d: 'obazb' }])).toEqual([
      { u: 'fo' },
      { d: 'o', meta },
      { d: 'baz', meta },
      { d: 'b', meta },
      { u: 'ar' },
    ])
  })
  it('deletes inserts', () => {
    expect(apply([{ i: 'foobazbar', meta }], [{ p: 3, d: 'baz' }])).toEqual([{ i: 'foo', meta }, { i: 'bar', meta }])
    expect(apply([{ i: 'foobazbar', meta }], [{ p: 0, d: 'foo' }])).toEqual([{ i: 'bazbar', meta }])
    expect(apply([{ i: 'foobazbar', meta }], [{ p: 6, d: 'bar' }])).toEqual([{ i: 'foobaz', meta }])
    expect(apply([{ u: 'foo' }, { i: 'baz', meta }, { u: 'bar' }], [{ p: 2, d: 'obazb' }])).toEqual([{ u: 'fo' }, { d: 'o', meta }, { d: 'b', meta }, { u: 'ar' }])
  })
  it('deletes over existing deletes', () => {
    expect(apply([{ u: 'foo' }, { d: 'baz', meta }, { u: 'bar' }], [{ p: 2, d: 'ob' }])).toEqual([
      { u: 'fo' },
      { d: 'o', meta },
      { d: 'baz', meta },
      { d: 'b', meta },
      { u: 'ar' },
    ])
  })
  it('throws ConsistencyError when the deleted text does not match', () => {
    expect(() => apply([{ u: 'foobazbar' }], [{ p: 3, d: 'xxx' }])).toThrow(ConsistencyError)
    expect(() => apply([{ u: 'foobazbar' }], [{ p: 0, d: 'xxx' }])).toThrow(ConsistencyError)
    expect(() => apply([{ u: 'foobazbar' }], [{ p: 6, d: 'xxx' }])).toThrow(ConsistencyError)
  })
  it('inserts before a trailing delete, after a lone delete', () => {
    expect(apply([{ u: 'foo' }, { d: 'bar', meta }], [{ p: 3, i: 'baz' }])).toEqual([{ u: 'foo' }, { i: 'baz', meta }, { d: 'bar', meta }])
    expect(apply([{ d: 'bar', meta }], [{ p: 0, i: 'baz' }])).toEqual([{ d: 'bar', meta }, { i: 'baz', meta }])
  })
  it('buildDiff starts from the initial content and compresses', () => {
    const m = { users: [u1], start_ts: 1, end_ts: 1 }
    expect(buildDiff('hello world', [{ v: 0, meta: m, op: [{ p: 5, i: ',' }] }, { v: 1, meta: { ...m, start_ts: 2, end_ts: 2 }, op: [{ p: 6, i: '!' }] }])).toEqual([
      { u: 'hello' },
      { i: ',!', meta: { users: [u1], start_ts: 1, end_ts: 2 } },
      { u: ' world' },
    ])
  })
})
