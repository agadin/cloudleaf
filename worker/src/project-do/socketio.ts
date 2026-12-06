/**
 * socket.io 0.9 packet codec (subset used by Overleaf's client fork 0.9.17-overleaf-6).
 * Grammar: `type:id[+]:endpoint[:data]`. Endpoint is always empty here.
 * Mirrors Overleaf's real-time service (services/real-time) framing.
 */

export type Packet =
  | { type: 'disconnect' }
  | { type: 'connect' }
  | { type: 'heartbeat' }
  | { type: 'message'; data: string }
  | { type: 'json'; data: unknown }
  | { type: 'event'; id?: number; ack?: boolean; name: string; args: unknown[] }
  | { type: 'ack'; ackId: number; args: unknown[] }
  | { type: 'error'; reason: string; advice?: string }
  | { type: 'noop' }

const TYPES = ['disconnect', 'connect', 'heartbeat', 'message', 'json', 'event', 'ack', 'error', 'noop'] as const

// Same regex as the 0.9 client/server parser.
const PACKET_RE = /([^:]+):([0-9]+)?(\+)?:([^:]+)?:?([\s\S]*)?/

export const CONNECT = '1::'
export const HEARTBEAT = '2::'
export const NOOP = '8::'
export const DISCONNECT = '0::'

/** Server → client event packet. */
export function encodeEvent(name: string, ...args: unknown[]): string {
  const payload: { name: string; args?: unknown[] } = { name }
  if (args.length > 0) payload.args = args
  return `5:::${JSON.stringify(payload)}`
}

/** Server → client ack for a client message `5:<id>+::…` → `6:::<id>+[args…]`. */
export function encodeAck(id: number, args: unknown[]): string {
  return `6:::${id}+${JSON.stringify(args)}`
}

export function encodeError(reason: string, advice?: string): string {
  return `7:::${reason}${advice != null ? '+' + advice : ''}`
}

/** Parse one packet. Returns null for unparseable input. */
export function decodePacket(raw: string): Packet | null {
  const m = PACKET_RE.exec(raw)
  if (!m) return null
  const typeIdx = Number(m[1])
  const type = TYPES[typeIdx]
  if (!type) return null
  const id = m[2] != null ? Number(m[2]) : undefined
  const ackFlag = m[3] === '+'
  const data = m[5] ?? ''
  switch (type) {
    case 'disconnect':
    case 'connect':
    case 'heartbeat':
    case 'noop':
      return { type }
    case 'message':
      return { type, data }
    case 'json':
      try {
        return { type, data: JSON.parse(data) }
      } catch {
        return null
      }
    case 'event': {
      let parsed: { name?: unknown; args?: unknown }
      try {
        parsed = JSON.parse(data)
      } catch {
        return null
      }
      if (!parsed || typeof parsed.name !== 'string') return null
      const args = Array.isArray(parsed.args) ? parsed.args : []
      return { type, id, ack: ackFlag || undefined, name: parsed.name, args }
    }
    case 'ack': {
      // `6:::<ackId>+<json>` or `6:::<ackId>`
      const am = /^([0-9]+)(\+)?(.*)/.exec(data)
      if (!am) return null
      let args: unknown[] = []
      if (am[2]) {
        try {
          const a = JSON.parse(am[3] ?? '[]')
          args = Array.isArray(a) ? a : []
        } catch {
          return null
        }
      }
      return { type, ackId: Number(am[1]), args }
    }
    case 'error': {
      const [reason, advice] = data.split('+')
      return { type, reason: reason ?? '', advice }
    }
  }
}

/** Generic encoder (used by tests to play the client). */
export function encodePacket(p: Packet): string {
  switch (p.type) {
    case 'disconnect':
      return DISCONNECT
    case 'connect':
      return CONNECT
    case 'heartbeat':
      return HEARTBEAT
    case 'noop':
      return NOOP
    case 'message':
      return `3:::${p.data}`
    case 'json':
      return `4:::${JSON.stringify(p.data)}`
    case 'event': {
      const payload: { name: string; args?: unknown[] } = { name: p.name }
      if (p.args.length) payload.args = p.args
      return `5:${p.id ?? ''}${p.ack ? '+' : ''}::${JSON.stringify(payload)}`
    }
    case 'ack':
      return encodeAck(p.ackId, p.args)
    case 'error':
      return encodeError(p.reason, p.advice)
  }
}

/** Upstream sid: 20 chars base64url of 15 random bytes. */
export function newSid(): string {
  const b = crypto.getRandomValues(new Uint8Array(15))
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_')
}

/** publicId sent in joinProjectResponse; must be unique per connection (dupIfSource relies on it). */
export function newPublicId(): string {
  const b = crypto.getRandomValues(new Uint8Array(15))
  return 'P.' + btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_')
}
