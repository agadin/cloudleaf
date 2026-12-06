/** Test helpers: a scripted socket.io 0.9 client over a real WebSocket to the ProjectDO. */
import { SELF } from 'cloudflare:test'
import type { SessionUser } from '../../src/contracts'
import { decodePacket, encodePacket, type Packet } from '../../src/project-do/socketio'
import { newObjectId } from '../../src/lib/ids'
import text from '../../src/project-do/vendor/sharejs-text.js'
import type { Op } from '../../src/project-do/vendor/sharejs-text'

export const makeUser = (first: string): SessionUser => ({
  id: newObjectId(),
  email: `${first.toLowerCase()}@example.com`,
  firstName: first,
  lastName: 'Tester',
})

export class TestClient {
  raw: string[] = []
  packets: Packet[] = []
  private nextId = 1
  private waiters: Array<() => void> = []
  publicId = ''
  closed = false

  constructor(public ws: WebSocket, public user: SessionUser) {
    ws.addEventListener('message', ev => {
      const data = String(ev.data)
      this.raw.push(data)
      const p = decodePacket(data)
      if (p) this.packets.push(p)
      this.waiters.splice(0).forEach(w => w())
    })
    ws.addEventListener('close', () => {
      this.closed = true
      this.waiters.splice(0).forEach(w => w())
    })
  }

  static async connect(projectId: string, user: SessionUser): Promise<TestClient> {
    const hs = await SELF.fetch(`http://cloudleaf.test/socket.io/1/?t=${Date.now()}&projectId=${projectId}`, {
      headers: { 'x-test-user': JSON.stringify(user) },
    })
    const sid = (await hs.text()).split(':')[0]
    const res = await SELF.fetch(`http://cloudleaf.test/socket.io/1/websocket/${sid}?projectId=${projectId}`, {
      headers: { Upgrade: 'websocket', 'x-test-user': JSON.stringify(user) },
    })
    if (!res.webSocket) throw new Error(`no websocket: ${res.status} ${await res.text()}`)
    res.webSocket.accept()
    const c = new TestClient(res.webSocket, user)
    const jp = await c.waitEvent('joinProjectResponse')
    c.publicId = (jp.args[0] as { publicId: string }).publicId
    return c
  }

  async waitFor<T>(pred: () => T | undefined | false, timeoutMs = 5000): Promise<T> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const r = pred()
      if (r) return r
      if (this.closed) throw new Error('socket closed while waiting')
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`timeout; got: ${this.raw.join(' | ').slice(0, 2000)}`)
      await new Promise<void>(res => {
        const t = setTimeout(res, left)
        this.waiters.push(() => {
          clearTimeout(t)
          res()
        })
      })
    }
  }

  events(name: string) {
    return this.packets.filter((p): p is Extract<Packet, { type: 'event' }> => p.type === 'event' && p.name === name)
  }

  waitEvent(name: string, n = 1) {
    return this.waitFor(() => {
      const ev = this.events(name)
      return ev.length >= n ? ev[n - 1] : undefined
    })
  }

  send(raw: string) {
    this.ws.send(raw)
  }

  emit(name: string, ...args: unknown[]) {
    this.send(encodePacket({ type: 'event', name, args }))
  }

  /** emit with callback: resolves with the ack args */
  async call(name: string, ...args: unknown[]): Promise<unknown[]> {
    const id = this.nextId++
    this.send(encodePacket({ type: 'event', id, ack: true, name, args }))
    const ack = await this.waitFor(() =>
      this.packets.find((p): p is Extract<Packet, { type: 'ack' }> => p.type === 'ack' && p.ackId === id),
    )
    return ack.args
  }

  close() {
    try {
      this.ws.close(1000, 'bye')
    } catch {
      /* closed */
    }
  }
}

/**
 * Minimal ShareJS client doc (FE vendor/libs/sharejs.js semantics): one inflight op, pending
 * op buffer, remote ops transformed with transformX(client, server), acks advance version.
 */
export class ClientDoc {
  inflight: Op | null = null
  pending: Op | null = null
  seen = 0
  constructor(public client: TestClient, public docId: string, public snapshot: string, public version: number) {}

  /** local edit */
  edit(op: Op) {
    this.snapshot = text.apply(this.snapshot, op)
    this.pending = this.pending ? text.compose(this.pending, op) : op
  }

  /** flush pending → inflight, returns the ack promise */
  flush(extra: Record<string, unknown> = {}) {
    if (this.inflight || !this.pending) return null
    this.inflight = this.pending
    this.pending = null
    return this.client.call('applyOtUpdate', this.docId, { doc: this.docId, op: this.inflight, v: this.version, ...extra })
  }

  /** process all otUpdateApplied for this doc received so far, in order */
  process() {
    const evs = this.client.events('otUpdateApplied').map(e => e.args[0] as { doc: string; v: number; op?: Op })
    for (; this.seen < evs.length; this.seen++) {
      const msg = evs[this.seen]!
      if (msg.doc !== this.docId) continue
      if (msg.v < this.version) continue // duplicate
      if (msg.v !== this.version) throw new Error(`Invalid version from server: got ${msg.v}, expected ${this.version}`)
      if (msg.op === undefined) {
        // ack
        if (!this.inflight) throw new Error('ack without inflight op')
        this.inflight = null
        this.version++
      } else {
        let op = msg.op
        if (this.inflight) [this.inflight, op] = text.transformX(this.inflight, op)
        if (this.pending) [this.pending, op] = text.transformX(this.pending, op)
        this.snapshot = text.apply(this.snapshot, op)
        this.version++
      }
    }
  }
}
