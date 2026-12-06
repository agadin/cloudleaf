import { describe, expect, it } from 'vitest'
import { decodePacket, encodeAck, encodeEvent, encodePacket, newPublicId, newSid } from '../../src/project-do/socketio'
import { decodeFromWebsockets, encodeForWebsockets, encodeJoinDocPayload, sanitizeUpdate, validateUpdate } from '../../src/project-do/ot'
import { TextOperation, textUpdateToChange } from '../../src/project-do/history'

describe('socket.io 0.9 codec', () => {
  it('decodes client events with and without ack ids', () => {
    expect(decodePacket('5:2+::{"name":"joinDoc","args":["abc",{"encodeRanges":true}]}')).toEqual({
      type: 'event', id: 2, ack: true, name: 'joinDoc', args: ['abc', { encodeRanges: true }],
    })
    expect(decodePacket('5:::{"name":"clientTracking.updatePosition","args":[{"row":1}]}')).toEqual({
      type: 'event', id: undefined, ack: undefined, name: 'clientTracking.updatePosition', args: [{ row: 1 }],
    })
    // args omitted
    expect(decodePacket('5:7+::{"name":"clientTracking.getConnectedUsers"}')).toMatchObject({ id: 7, ack: true, args: [] })
    // data may contain ':'
    expect(decodePacket('5:::{"name":"x","args":["a:b::c"]}')).toMatchObject({ args: ['a:b::c'] })
  })

  it('decodes control packets', () => {
    expect(decodePacket('0::')).toEqual({ type: 'disconnect' })
    expect(decodePacket('1::')).toEqual({ type: 'connect' })
    expect(decodePacket('2::')).toEqual({ type: 'heartbeat' })
    expect(decodePacket('8::')).toEqual({ type: 'noop' })
    expect(decodePacket('7:::1+0')).toEqual({ type: 'error', reason: '1', advice: '0' })
    expect(decodePacket('6:::12+[null,["l"],3]')).toEqual({ type: 'ack', ackId: 12, args: [null, ['l'], 3] })
    expect(decodePacket('garbage')).toBeNull()
    expect(decodePacket('5:::not json')).toBeNull()
  })

  it('encodes server packets exactly like upstream', () => {
    expect(encodeEvent('otUpdateApplied', { v: 17, doc: 'd' })).toBe('5:::{"name":"otUpdateApplied","args":[{"v":17,"doc":"d"}]}')
    expect(encodeEvent('reconnectGracefully')).toBe('5:::{"name":"reconnectGracefully"}')
    expect(encodeAck(3, [])).toBe('6:::3+[]')
    expect(encodeAck(2, [null, ['x'], 4, [], {}, 'sharejs-text-ot', { canSkipLeaveDoc: true }])).toBe(
      '6:::2+[null,["x"],4,[],{},"sharejs-text-ot",{"canSkipLeaveDoc":true}]',
    )
    // round trip
    const p = { type: 'event' as const, id: 4, ack: true, name: 'applyOtUpdate', args: ['d', { op: [{ p: 0, i: 'x' }], v: 1 }] }
    expect(decodePacket(encodePacket(p))).toEqual(p)
  })

  it('generates ids in upstream format', () => {
    expect(newSid()).toMatch(/^[A-Za-z0-9_-]{20}$/)
    expect(newPublicId()).toMatch(/^P\.[A-Za-z0-9_-]{20}$/)
    expect(newPublicId()).not.toBe(newPublicId())
  })
})

describe('UTF-8 escaping + sanitising quirks', () => {
  it('escapes lines as unescape(encodeURIComponent(line))', () => {
    expect(encodeForWebsockets('héllo')).toBe('hÃ©llo')
    expect(encodeForWebsockets('😀')).toBe('ð\u009f\u0098\u0080')
    expect(decodeFromWebsockets(encodeForWebsockets('añ😀∑'))).toBe('añ😀∑')
    expect(() => encodeForWebsockets('\ud83d')).toThrow(URIError)
  })

  it('escapes ranges only when encodeRanges is set; ops never', () => {
    const ranges = {
      comments: [{ id: 'c', op: { p: 0, c: 'é', t: 'c' } }],
      changes: [{ id: 'x', op: { p: 0, i: 'ü' }, metadata: {} }],
    }
    const a = encodeJoinDocPayload(['é'], ranges, true)
    expect(a.lines).toEqual(['Ã©'])
    expect(a.ranges.comments![0]!.op.c).toBe('Ã©')
    expect(a.ranges.changes![0]!.op.i).toBe('Ã¼')
    const b = encodeJoinDocPayload(['é'], ranges, false)
    expect(b.ranges.comments![0]!.op.c).toBe('é')
    expect(ranges.comments[0]!.op.c).toBe('é') // input untouched
  })

  it('replaces every surrogate (even valid pairs) in inserts with U+FFFD', () => {
    const u = sanitizeUpdate({ op: [{ p: 0, i: 'a😀b\ud835' }, { p: 0, d: '😀' }], v: 0 })
    expect(u.op[0]).toEqual({ p: 0, i: 'a��b�' })
    expect(u.op[1]).toEqual({ p: 0, d: '😀' }) // deletes untouched
  })

  it('validates updates strictly', () => {
    const doc = '0123456789abcdef01234567'
    expect(validateUpdate({ doc, op: [{ p: 0, i: 'x' }], v: 0 })).toBeNull()
    expect(validateUpdate({ op: [{ p: 0, c: 'x', t: doc }], v: 0, meta: { tc: '0123456789abcdef01' } })).toBeNull()
    expect(validateUpdate({ op: [], v: 0 })).not.toBeNull()
    expect(validateUpdate({ op: [{ p: -1, i: 'x' }], v: 0 })).not.toBeNull()
    expect(validateUpdate({ op: [{ p: 0, i: 'x', extra: 1 }], v: 0 })).not.toBeNull()
    expect(validateUpdate({ op: [{ p: 0, i: 'x' }], v: 0, meta: { source: 'evil' } })).not.toBeNull()
    expect(validateUpdate({ op: [{ p: 0, i: 'x' }], v: 0, meta: { tc: 'short' } })).not.toBeNull()
    expect(validateUpdate({ op: [{ p: 0, i: 'x' }], v: 1.5 })).not.toBeNull()
  })
})

describe('history translation', () => {
  it('TextOperation normalises like overleaf-editor-core', () => {
    const op = new TextOperation().retain(2).remove(3).insert('ab').retain(1)
    expect(op.toJSON()).toEqual([2, 'ab', -3, 1])
    const a = TextOperation.fromJSON([3, 'xy', 2])
    const b = TextOperation.fromJSON([1, -2, 4])
    expect(a.compose(b).toJSON()).toEqual([1, 'xy', -2, 2])
    expect(a.compose(b).apply('abcde')).toBe(b.apply(a.apply('abcde')))
  })

  it('converts a multi-component sharejs update into one composed text operation', () => {
    // doc "hello world" (11 chars): insert at 6, then delete at 0 (goes backwards → two ops composed)
    const change = textUpdateToChange(
      { doc: 'd1', op: [{ p: 6, i: 'big ' }, { p: 0, d: 'he' }], v: 7, meta: { user_id: 'u1', ts: 0 } },
      'd1', '/main.tex', 11,
    )!
    expect(change).toEqual({
      operations: [{ pathname: 'main.tex', textOperation: [-2, 4, 'big ', 5] }],
      timestamp: '1970-01-01T00:00:00.000Z',
      authors: [],
      v2Authors: ['u1'],
      v2DocVersions: { d1: { pathname: 'main.tex', v: 7 } },
    })
    expect(TextOperation.fromJSON((change.operations[0] as { textOperation: number[] }).textOperation).apply('hello world')).toBe('llo big world')
  })

  it('records external origin', () => {
    const change = textUpdateToChange({ op: [{ p: 0, i: 'x' }], v: 0, meta: { type: 'external', source: 'upload', ts: 0 } }, 'd', 'a.tex', 0)!
    expect(change.origin).toEqual({ kind: 'upload' })
    expect(change.v2Authors).toEqual([])
  })
})
