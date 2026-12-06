import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test'
import { afterEach, describe, expect, it } from 'vitest'
import { newObjectId } from '../../src/lib/ids'
import { R2Keys, type DocState } from '../../src/contracts'
import type { ProjectDO } from '../../src/project-do'
import { decodeFromWebsockets } from '../../src/project-do/ot'
import RangesTracker from '../../src/project-do/vendor/ranges-tracker.js'
import { ClientDoc, TestClient, makeUser } from './helpers'

const clients: TestClient[] = []

// contracts.DocState uses `unknown[]`, which the RPC stub typing maps to `never`; cast back.
const getDoc = async (stub: DurableObjectStub<ProjectDO>, id: string) => (await stub.getDoc(id)) as unknown as DocState | null

afterEach(() => {
  clients.splice(0).forEach(c => c.close())
})

async function setup(lines = ['hello world']) {
  const projectId = newObjectId()
  const docId = newObjectId()
  const stub = env.PROJECT_DO.getByName(projectId)
  await stub.init(projectId)
  await stub.createDoc(docId, lines, null)
  return { projectId, docId, stub }
}

async function connect(projectId: string, name: string) {
  const c = await TestClient.connect(projectId, makeUser(name))
  clients.push(c)
  return c
}

async function join(c: TestClient, docId: string, ...rest: unknown[]) {
  const args = rest.length ? rest : [{ encodeRanges: true, supportsHistoryOT: true }]
  const res = await c.call('joinDoc', docId, ...args)
  if (res[0] !== null) throw new Error(`joinDoc failed: ${JSON.stringify(res[0])}`)
  const [, lines, version, ops, ranges, type, extra] = res as [null, string[], number, unknown[], unknown, string, unknown]
  return { lines: lines.map(decodeFromWebsockets), version, ops, ranges, type, extra }
}

describe('handshake + connect', () => {
  it('answers the socket.io handshake with sid:60:60:websocket', async () => {
    const pid = newObjectId()
    const res = await SELF.fetch(`http://x/socket.io/1/?t=1&projectId=${pid}`, { headers: { 'x-test-user': JSON.stringify(makeUser('A')) } })
    expect(res.status).toBe(200)
    expect(await res.text()).toMatch(/^[A-Za-z0-9_-]{20}:60:60:websocket$/)
    const bad = await SELF.fetch('http://x/socket.io/1/?t=1&projectId=nope', { headers: { 'x-test-user': JSON.stringify(makeUser('A')) } })
    expect(bad.status).toBe(403)
    const anon = await SELF.fetch(`http://x/socket.io/1/?t=1&projectId=${pid}`)
    expect(anon.status).toBe(403)
  })

  it('sends 1:: then joinProjectResponse with a fresh publicId per connection', async () => {
    const { projectId } = await setup()
    const a = await connect(projectId, 'Ada')
    expect(a.raw[0]).toBe('1::')
    const jp = (await a.waitEvent('joinProjectResponse')).args[0] as Record<string, unknown>
    expect(jp).toMatchObject({ permissionsLevel: 'owner', protocolVersion: 2 })
    expect((jp.project as { _id: string })._id).toBe(projectId)
    const b = await connect(projectId, 'Bob')
    expect(b.publicId).not.toBe(a.publicId)
    expect(await env.PROJECT_DO.getByName(projectId).connectedCount()).toBe(2)
  })

  it('rejects users without access (403 at upgrade)', async () => {
    const { projectId } = await setup()
    const u = makeUser('Eve')
    ;((globalThis as Record<string, unknown>).__testPermissions as Record<string, null>)[u.id] = null
    const res = await SELF.fetch(`http://x/socket.io/1/websocket/abc?projectId=${projectId}`, {
      headers: { Upgrade: 'websocket', 'x-test-user': JSON.stringify(u) },
    })
    expect(res.status).toBe(403)
  })
})

describe('joinDoc', () => {
  it('supports all variadic forms and returns the upstream ack shape', async () => {
    const { projectId, docId } = await setup(['\\documentclass{article}', 'é'])
    const a = await connect(projectId, 'Ada')
    const r1 = await a.call('joinDoc', docId)
    expect(r1).toEqual([null, ['\\documentclass{article}', 'Ã©'], 0, [], {}, 'sharejs-text-ot', { canSkipLeaveDoc: true }])
    expect((await a.call('joinDoc', docId, 0))[2]).toBe(0)
    expect((await a.call('joinDoc', docId, { encodeRanges: true }))[0]).toBeNull()
    expect((await a.call('joinDoc', docId, 0, { encodeRanges: true, age: 5, supportsHistoryOT: true }))[0]).toBeNull()
    expect(await a.call('joinDoc', docId, 'x', 'y')).toEqual([{ message: 'unexpected arguments' }])
    expect(await a.call('leaveDoc', docId)).toEqual([null])
  })

  it('errors when the requested ops are not available', async () => {
    const { projectId, docId } = await setup()
    const a = await connect(projectId, 'Ada')
    expect(await a.call('joinDoc', docId, 5, {})).toEqual([{ message: 'doc updater could not load requested ops' }])
  })

  it('rejects unknown option keys (strict schema) and disconnects', async () => {
    const { projectId, docId } = await setup()
    const a = await connect(projectId, 'Ada')
    const res = await a.call('joinDoc', docId, 0, { bogus: true })
    expect((res[0] as { message: string }).message).toBeTruthy()
    await a.waitFor(() => a.closed || a.raw.includes('0::'))
  })
})

describe('two-client OT session', () => {
  it('converges under concurrent edits with correct acks and ordering', async () => {
    const { projectId, docId, stub } = await setup(['hello world'])
    const a = await connect(projectId, 'Ada')
    const b = await connect(projectId, 'Bob')
    const ja = await join(a, docId)
    const jb = await join(b, docId)
    const da = new ClientDoc(a, docId, ja.lines.join('\n'), ja.version)
    const db = new ClientDoc(b, docId, jb.lines.join('\n'), jb.version)

    // Round 1: both edit concurrently at version 0, including a tie at the same position.
    da.edit([{ p: 0, i: 'A' }])
    db.edit([{ p: 0, i: 'B' }, { p: 8, d: 'orld' }])
    const [ackA, ackB] = await Promise.all([da.flush(), db.flush()])
    expect(ackA).toEqual([])
    expect(ackB).toEqual([])

    // Several more rounds with interleaving
    for (let round = 0; round < 6; round++) {
      await a.waitFor(() => (da.process(), !da.inflight))
      await b.waitFor(() => (db.process(), !db.inflight))
      da.edit([{ p: Math.min(round, da.snapshot.length), i: `a${round}` }])
      db.edit([{ p: db.snapshot.length, i: `b${round}` }])
      if (db.snapshot.length > 3) db.edit([{ p: 1, d: db.snapshot.slice(1, 2) }])
      await Promise.all([da.flush(), db.flush()])
    }
    await a.waitFor(() => (da.process(), !da.inflight && !da.pending))
    await b.waitFor(() => (db.process(), !db.inflight && !db.pending))
    // make sure each side has seen all ops
    const server = (await getDoc(stub, docId))!
    await a.waitFor(() => (da.process(), da.version === server.version))
    await b.waitFor(() => (db.process(), db.version === server.version))

    expect(da.snapshot).toBe(server.lines.join('\n'))
    expect(db.snapshot).toBe(server.lines.join('\n'))
    expect(server.version).toBe(14)

    // otUpdateApplied versions are contiguous 0..13 per client (acks + remote ops)
    for (const c of [a, b]) {
      const vs = c.events('otUpdateApplied').map(e => (e.args[0] as { v: number }).v)
      expect(vs).toEqual([...Array(14).keys()])
    }
    // acks to the sender carry only {v, doc}; remote ops carry meta.source/user_id/ts
    const aEvents = a.events('otUpdateApplied').map(e => e.args[0] as Record<string, unknown>)
    const own = aEvents.filter(e => !('op' in e))
    const remote = aEvents.filter(e => 'op' in e)
    expect(own.length).toBe(7)
    expect(Object.keys(own[0]!).sort()).toEqual(['doc', 'v'])
    expect(remote[0]!.meta).toMatchObject({ source: b.publicId, user_id: b.user.id })
    expect(typeof (remote[0]!.meta as { ts: number }).ts).toBe('number')

    // the ack (6:::id+[]) precedes the sender's otUpdateApplied for the same op
    const firstAckIdx = a.raw.findIndex(r => r.startsWith('6:::') && r.endsWith('+[]'))
    const firstAppliedIdx = a.raw.findIndex(r => r.startsWith('5:::{"name":"otUpdateApplied","args":[{"v":'))
    expect(firstAckIdx).toBeGreaterThan(-1)
    expect(firstAckIdx).toBeLessThan(firstAppliedIdx)

    // history recorded one change per applied text update
    const hist = await stub.getHistoryChanges(0)
    expect(hist.changes.length).toBe(1 + 14) // add-doc + 14 edits
    expect(hist.changes[1]!.change.operations[0]).toHaveProperty('textOperation')
  })

  it('detects duplicate resubmission via dupIfSource', async () => {
    const { projectId, docId, stub } = await setup(['abc'])
    const a = await connect(projectId, 'Ada')
    const b = await connect(projectId, 'Bob')
    await join(a, docId)
    await join(b, docId)
    const update = { doc: docId, op: [{ p: 3, i: 'd' }], v: 0 }
    expect(await a.call('applyOtUpdate', docId, update)).toEqual([])
    await b.waitEvent('otUpdateApplied')

    // "Reconnect" as a new connection and resend the same inflight op with the old publicId
    const a2 = await connect(projectId, 'Ada')
    await join(a2, docId, 0, {})
    const bBefore = b.events('otUpdateApplied').length
    expect(await a2.call('applyOtUpdate', docId, { ...update, dupIfSource: [a.publicId] })).toEqual([])
    const ack = await a2.waitEvent('otUpdateApplied')
    expect(ack.args[0]).toEqual({ v: 0, doc: docId })
    // nobody else hears about the duplicate, and the doc is unchanged
    await new Promise(r => setTimeout(r, 100))
    expect(b.events('otUpdateApplied').length).toBe(bBefore)
    expect((await getDoc(stub, docId))!).toMatchObject({ lines: ['abcd'], version: 1 })
  })

  it('reconnecting client catches up via joinDoc(fromVersion)', async () => {
    const { projectId, docId } = await setup(['x'])
    const a = await connect(projectId, 'Ada')
    const ja = await join(a, docId)
    a.close()
    const b = await connect(projectId, 'Bob')
    await join(b, docId)
    for (let v = 0; v < 3; v++) expect(await b.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 0, i: String(v) }], v })).toEqual([])
    const a2 = await connect(projectId, 'Ada')
    const rejoin = await join(a2, docId, ja.version, { encodeRanges: true, age: 1000 })
    expect(rejoin.version).toBe(3)
    expect((rejoin.ops as Array<{ v: number; op: unknown; meta: { source: string } }>).map(o => [o.v, o.op, o.meta.source])).toEqual([
      [0, [{ p: 0, i: '0' }], b.publicId],
      [1, [{ p: 0, i: '1' }], b.publicId],
      [2, [{ p: 0, i: '2' }], b.publicId],
    ])
    // the stale client's old-version op is transformed server side
    expect(await a2.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 1, i: '!' }], v: 0 })).toEqual([])
    const ack = await a2.waitFor(() => a2.events('otUpdateApplied').find(e => !('op' in (e.args[0] as object))))
    expect(ack.args[0]).toEqual({ v: 3, doc: docId })
    const final = await join(b, docId)
    expect(final.lines).toEqual(['210x!'])
  })

  it('reports errors with otUpdateError and disconnects (op at future version, delete mismatch)', async () => {
    const { projectId, docId } = await setup(['abc'])
    const a = await connect(projectId, 'Ada')
    await join(a, docId)
    expect(await a.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 0, d: 'zz' }], v: 0 })).toEqual([])
    const err = await a.waitEvent('otUpdateError')
    expect(err.args).toEqual(['Delete component does not match', { project_id: projectId, doc_id: docId, error: 'Delete component does not match' }])
    await a.waitFor(() => a.closed || a.raw.includes('0::'))

    const b = await connect(projectId, 'Bob')
    await join(b, docId)
    await b.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 0, i: 'x' }], v: 9 })
    expect((await b.waitEvent('otUpdateError')).args[0]).toBe('Op at future version')
  })

  it("enforces the version window ('Op too old')", async () => {
    const { projectId, docId, stub } = await setup(['a'])
    for (let i = 0; i < 81; i++) await stub.setDocLines(docId, [`a${i}`], null, 'test')
    const a = await connect(projectId, 'Ada')
    await join(a, docId)
    await a.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 0, i: 'x' }], v: 0 })
    expect((await a.waitEvent('otUpdateError')).args[0]).toBe('Op too old')
  })

  it('requires edit permission (readOnly may only comment)', async () => {
    const { projectId, docId } = await setup(['abc'])
    const u = makeUser('Rita')
    ;((globalThis as Record<string, unknown>).__testPermissions as Record<string, string>)[u.id] = 'readOnly'
    const r = await TestClient.connect(projectId, u)
    clients.push(r)
    await join(r, docId)
    const threadId = newObjectId()
    expect(await r.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 0, c: 'ab', t: threadId }], v: 0 })).toEqual([])
    expect(await r.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 0, i: 'x' }], v: 1 })).toEqual([{ message: 'not authorized' }])
  })
})

describe('ranges / track changes', () => {
  it('tracked inserts create changes whose ids match the client RangesTracker', async () => {
    const { projectId, docId, stub } = await setup(['hello world'])
    const a = await connect(projectId, 'Ada')
    const b = await connect(projectId, 'Bob')
    await join(a, docId)
    await join(b, docId)
    const tc = '0123456789abcdef01'
    const op = [{ p: 6, i: 'big ' }, { p: 0, i: 'X' }]
    expect(await a.call('applyOtUpdate', docId, { doc: docId, op, v: 0, meta: { tc } })).toEqual([])

    // client side mints the same ids from the same seed
    const local = new RangesTracker([], [])
    local.track_changes = true
    local.setIdSeed(tc)
    for (const c of op) local.applyOp(c, { user_id: a.user.id })

    const doc = (await getDoc(stub, docId))!
    const changes = doc.ranges.changes as Array<{ id: string; op: unknown; metadata: { user_id: string } }>
    expect(changes.map(c => c.id).sort()).toEqual(local.changes.map(c => c.id).sort())
    expect(changes.map(c => c.id)).toContain(tc + '000001')
    expect(changes.every(c => c.metadata.user_id === a.user.id)).toBe(true)
    // the remote client receives meta.tc so it can do the same
    const remote = (await b.waitEvent('otUpdateApplied')).args[0] as { meta: { tc: string } }
    expect(remote.meta.tc).toBe(tc)

    // joinDoc with encodeRanges escapes range text
    const j = await join(b, docId)
    expect((j.ranges as { changes: Array<{ op: { i: string } }> }).changes.map(c => c.op.i).sort()).toEqual(['X', 'big '])

    // accept one, reject the other (server-side inverse op)
    await stub.acceptChanges(docId, [tc + '000001'])
    const after = (await getDoc(stub, docId))!
    expect(after.version).toBe(1) // no version bump
    const remaining = (after.ranges.changes as Array<{ id: string }>).map(c => c.id)
    expect(remaining).toHaveLength(1)
    await stub.rejectChanges(docId, remaining, a.user.id)
    const rejected = (await getDoc(stub, docId))!
    expect(rejected.ranges.changes ?? []).toEqual([])
    expect(rejected.version).toBe(2)
    expect(after.lines).toEqual(['Xhello big world'])
    expect(rejected.lines).toEqual(['hello big world'])
  })

  it('tracked deletes are rejected by re-inserting with the undo flag', async () => {
    const { projectId, docId, stub } = await setup(['hello world'])
    const a = await connect(projectId, 'Ada')
    await join(a, docId)
    await a.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 0, d: 'hello ' }], v: 0, meta: { tc: 'aaaaaaaaaaaaaaaaaa' } })
    let doc = (await getDoc(stub, docId))!
    expect(doc.lines).toEqual(['world'])
    expect(doc.ranges.changes).toMatchObject([{ id: 'aaaaaaaaaaaaaaaaaa000001', op: { p: 0, d: 'hello ' } }])
    await stub.rejectChanges(docId, ['aaaaaaaaaaaaaaaaaa000001'], a.user.id)
    doc = (await getDoc(stub, docId))!
    expect(doc.lines).toEqual(['hello world'])
    expect(doc.ranges).toEqual({})
  })

  it('comments are added via OT and removed via deleteComment', async () => {
    const { projectId, docId, stub } = await setup(['hello world'])
    const a = await connect(projectId, 'Ada')
    await join(a, docId)
    const t = newObjectId()
    await a.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 6, c: 'world', t }], v: 0 })
    expect((await stub.getRanges())[0]).toMatchObject({ id: docId, ranges: { comments: [{ id: t, op: { p: 6, c: 'world', t } }] } })
    // comments do not reach history (historyRangesSupport=false)
    expect((await stub.getHistoryChanges(0)).changes).toHaveLength(1)
    await stub.deleteComment(docId, t, a.user.id)
    expect(await stub.getRanges()).toEqual([])
  })
})

describe('unicode', () => {
  it('sanitises emoji in inserts to U+FFFD pairs like upstream, and escapes joinDoc lines', async () => {
    const { projectId, docId, stub } = await setup(['ä 😀'])
    const a = await connect(projectId, 'Ada')
    const b = await connect(projectId, 'Bob')
    const ja = await a.call('joinDoc', docId, { encodeRanges: true })
    // raw wire lines are UTF-8-as-Latin-1
    expect(ja[1]).toEqual(['Ã¤ ð\u009f\u0098\u0080'])
    await join(b, docId)
    expect(await a.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 5, i: '🎉!' }], v: 0 })).toEqual([])
    const remote = (await b.waitEvent('otUpdateApplied')).args[0] as { op: Array<{ i: string }> }
    expect(remote.op[0]!.i).toBe('��!') // others see the sanitised insert; ops are not escaped
    const doc = (await getDoc(stub, docId))!
    expect(doc.lines).toEqual(['ä 😀��!'])
    expect((await join(b, docId)).lines).toEqual(['ä 😀��!'])
    // positions are UTF-16 code units: delete the existing emoji (2 units)
    expect(await a.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 2, d: '😀' }], v: 1 })).toEqual([])
    expect((await getDoc(stub, docId))!.lines).toEqual(['ä ��!'])
  })
})

describe('presence', () => {
  it('broadcasts cursor updates and lists connected users', async () => {
    const { projectId, docId } = await setup(['abc'])
    const a = await connect(projectId, 'Ada')
    const b = await connect(projectId, 'Bob')
    await join(a, docId)
    // not joined to doc → ignored
    a.emit('clientTracking.updatePosition', { row: 0, column: 1, doc_id: newObjectId() })
    a.emit('clientTracking.updatePosition', { row: 0, column: 2, doc_id: docId })
    const upd = await b.waitEvent('clientTracking.clientUpdated')
    expect(upd.args[0]).toEqual({ row: 0, column: 2, doc_id: docId, id: a.publicId, user_id: a.user.id, email: a.user.email, name: 'Ada Tester' })
    expect(b.events('clientTracking.clientUpdated')).toHaveLength(1)
    await a.waitEvent('clientTracking.clientUpdated') // sender too
    const [err, users] = await b.call('clientTracking.getConnectedUsers')
    expect(err).toBeNull()
    expect((users as Array<{ client_id: string; cursorData?: unknown }>).find(u => u.client_id === a.publicId)).toMatchObject({
      user_id: a.user.id, first_name: 'Ada', connected: true, cursorData: { row: 0, column: 2, doc_id: docId },
    })
    a.close()
    const gone = await b.waitEvent('clientTracking.clientDisconnected')
    expect(gone.args).toEqual([a.publicId])
  })
})

describe('heartbeat + RPC', () => {
  it('alarm sends 2:: to sockets; client 2:: gets auto-response 8::', async () => {
    const { projectId, stub } = await setup()
    const a = await connect(projectId, 'Ada')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    await a.waitFor(() => a.raw.includes('2::'))
    a.send('2::')
    await a.waitFor(() => a.raw.includes('8::'))
  })

  it('emitToRoom / emitToDoc reach joined clients; userRemovedFromProject revokes access', async () => {
    const { projectId, docId, stub } = await setup()
    const a = await connect(projectId, 'Ada')
    const b = await connect(projectId, 'Bob')
    await join(a, docId)
    await stub.emitToRoom('reciveNewDoc', 'folder1', { _id: 'd', name: 'x.tex' }, 'editor', a.user.id)
    expect((await b.waitEvent('reciveNewDoc')).args).toEqual(['folder1', { _id: 'd', name: 'x.tex' }, 'editor', a.user.id])
    await stub.emitToDoc(docId, 'broadcastDocMeta', { docId, meta: {} })
    await a.waitEvent('broadcastDocMeta')
    expect(b.events('broadcastDocMeta')).toHaveLength(0)
    await stub.emitToRoom('userRemovedFromProject', b.user.id)
    await b.waitEvent('project:access:revoked')
    await b.waitFor(() => b.closed || b.raw.includes('0::'))
    expect(a.events('userRemovedFromProject')).toHaveLength(0)
  })

  it('setDocLines diffs into an external op broadcast to clients', async () => {
    const { projectId, docId, stub } = await setup(['line one', 'line two'])
    const a = await connect(projectId, 'Ada')
    await join(a, docId)
    await stub.setDocLines(docId, ['line one', 'line 2', 'three'], null, 'upload')
    const ev = (await a.waitEvent('otUpdateApplied')).args[0] as { v: number; op: unknown[]; meta: { type: string; source: string } }
    expect(ev.v).toBe(0)
    expect(ev.meta).toMatchObject({ type: 'external', source: 'upload' })
    expect((await getDoc(stub, docId))!.lines).toEqual(['line one', 'line 2', 'three'])
    const all = await stub.getAllDocs()
    expect(all[docId]).toEqual({ lines: ['line one', 'line 2', 'three'], version: 1 })
    const hist = await stub.getHistoryChanges(1)
    expect(hist.changes[0]!.change.origin).toEqual({ kind: 'upload' })
  })

  it('createDoc records add-file history + blob; deleteDoc removes', async () => {
    const { docId, stub } = await setup(['abc'])
    const h = await stub.getHistoryChanges(0)
    const add = h.changes[0]!.change.operations[0] as { file: { hash: string; stringLength: number } }
    expect(add.file).toEqual({ hash: 'f2ba8f84ab5c1bce84a7b441cb1959cfc7093b7f', stringLength: 3 })
    expect(await (await env.BLOBS.get(R2Keys.blob(add.file.hash)))!.text()).toBe('abc')
    await stub.deleteDoc(docId)
    expect(await getDoc(stub, docId)).toBeNull()
    const h2 = await stub.getHistoryChanges(0)
    expect(h2.changes[1]!.change.operations[0]).toMatchObject({ newPathname: '' })
  })

  it('spills docs over 1.5 MB to R2 and reloads them', async () => {
    const big = 'x'.repeat(1_600_000)
    const { projectId, docId, stub } = await setup([big])
    expect(await env.BLOBS.head(R2Keys.bigDoc(projectId, docId))).not.toBeNull()
    await stub.setDocLines(docId, ['y' + big], null, 'test')
    // drop in-memory cache → must reload from R2
    await runInDurableObject(stub, (inst: ProjectDO) => {
      ;(inst as unknown as { docs: Map<string, unknown> }).docs.clear()
    })
    const doc = (await getDoc(stub, docId))!
    expect(doc.version).toBe(1)
    expect(doc.lines[0]!.length).toBe(1_600_001)
    // shrinking moves it back into SQLite
    await stub.setDocLines(docId, ['small'], null, 'test')
    expect(await env.BLOBS.head(R2Keys.bigDoc(projectId, docId))).toBeNull()
  })

  it('persists across eviction (state reloads from SQLite)', async () => {
    const { projectId, docId, stub } = await setup(['abc'])
    const a = await connect(projectId, 'Ada')
    await join(a, docId)
    await a.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 0, i: 'z' }], v: 0 })
    await runInDurableObject(stub, (inst: ProjectDO) => {
      ;(inst as unknown as { docs: Map<string, unknown> }).docs.clear()
    })
    expect((await getDoc(stub, docId))!).toMatchObject({ lines: ['zabc'], version: 1 })
  })

  it('survives hibernation: socket attachments (publicId, joined docs) and doc state are restored', async () => {
    const { projectId, docId, stub } = await setup(['abc'])
    const a = await connect(projectId, 'Ada')
    const b = await connect(projectId, 'Bob')
    await join(a, docId)
    await join(b, docId)
    expect(await a.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 0, i: '1' }], v: 0 })).toEqual([])
    await evictDurableObject(stub) // hibernates websockets, drops in-memory state
    expect(await a.call('applyOtUpdate', docId, { doc: docId, op: [{ p: 0, i: '2' }], v: 1 })).toEqual([])
    const remote = await b.waitFor(() => b.events('otUpdateApplied').map(e => e.args[0] as { v: number; meta?: { source: string } }).find(u => u.v === 1))
    expect(remote.meta!.source).toBe(a.publicId)
    expect(await getDoc(stub, docId)).toMatchObject({ lines: ['21abc'], version: 2 })
    expect(await stub.connectedCount()).toBe(2)
  })
})
