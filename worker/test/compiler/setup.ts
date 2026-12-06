// Node shims for Workers-only APIs used by the compiler module.
import { timingSafeEqual } from 'node:crypto'

process.env.CLOUDLEAF_AGENT_NO_LISTEN = '1' // importing compiler/agent/agent.mjs must not open a port
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean }
if (!subtle.timingSafeEqual) {
  const bytes = (v: ArrayBuffer | ArrayBufferView) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v))
  subtle.timingSafeEqual = (a, b) => timingSafeEqual(bytes(a), bytes(b))
}
