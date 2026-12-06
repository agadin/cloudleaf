/**
 * `.clbak` — Cloudleaf encrypted backup container (version 1).
 *
 *   header (80 bytes, all integers big-endian)
 *     0  6  magic "CLBAK\x1a"
 *     6  1  format version = 1
 *     7  1  key mode: 1 = stored random key, 2 = passphrase (PBKDF2-HMAC-SHA256)
 *     8  4  plaintext chunk size C (bytes)
 *    12  4  PBKDF2 iterations (0 in stored-key mode)
 *    16 16  PBKDF2 salt (zeros in stored-key mode)
 *    32 16  file salt (random per file)
 *    48  8  key id = first 8 bytes of the key fingerprint digest (detects a wrong key before decrypting)
 *    56  8  nonce prefix (random per file)
 *    64 16  reserved (zeros)
 *   chunks
 *     ciphertext of exactly C plaintext bytes + 16-byte GCM tag, repeated; the LAST chunk holds 0..C
 *     plaintext bytes and is the only one flagged final.
 *
 * Keys: master = stored 256-bit key, or PBKDF2-SHA256(passphrase, kdfSalt, iterations, 32 bytes).
 *       file key = HKDF-SHA256(ikm = master, salt = file salt, info = "cloudleaf clbak v1 file key", 32 bytes)
 * Chunk i: AES-256-GCM, nonce = nonce prefix (8) || uint32be(i), AAD = header (80 bytes) || final flag (1 byte).
 * Binding the header prevents parameter tampering; the counter in the nonce prevents reordering/dropping;
 * the final flag in the AAD prevents truncation (also at a chunk boundary) and extension.
 * Plaintext = a zip archive (see archive.ts). Mirrors tools/clbak-decrypt.mjs — keep both in sync.
 */

export const MAGIC = new Uint8Array([0x43, 0x4c, 0x42, 0x41, 0x4b, 0x1a]) // "CLBAK\x1a"
export const VERSION = 1
export const HEADER_LEN = 80
export const TAG_LEN = 16
export const DEFAULT_CHUNK = 1024 * 1024
export const PBKDF2_ITERATIONS = 600_000
export const MODE_STORED = 1
export const MODE_PASSPHRASE = 2
const FILE_KEY_INFO = new TextEncoder().encode('cloudleaf clbak v1 file key')
const FINGERPRINT_DOMAIN = new TextEncoder().encode('cloudleaf-backup-key-fingerprint-v1\0')

export class ClbakError extends Error {
  constructor(
    public kind: 'format' | 'wrong-key' | 'tampered' | 'truncated',
    message: string,
  ) {
    super(message)
    this.name = 'ClbakError'
  }
}

export interface ClbakHeader {
  version: number
  mode: number
  chunkSize: number
  iterations: number
  kdfSalt: Uint8Array
  fileSalt: Uint8Array
  keyId: Uint8Array
  noncePrefix: Uint8Array
  raw: Uint8Array
}

// ---------- encoding helpers ----------
export function b64url(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export function fromB64url(s: string): Uint8Array {
  const clean = s.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  if (!/^[A-Za-z0-9+/]*$/.test(clean)) throw new Error('invalid base64url')
  const b = atob(clean + '==='.slice((clean.length + 3) % 4))
  const out = new Uint8Array(b.length)
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i)
  return out
}
export const hex = (b: Uint8Array) => [...b].map(x => x.toString(16).padStart(2, '0')).join('')
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

/** Parse a user-typed recovery key (base64url of 32 bytes, whitespace/dashes-at-ends tolerated). */
export function parseRecoveryKey(s: string): Uint8Array {
  let k: Uint8Array
  try {
    k = fromB64url(s.trim())
  } catch {
    throw new ClbakError('wrong-key', 'The recovery key is not valid (expected 43 characters of base64url).')
  }
  if (k.length !== 32) throw new ClbakError('wrong-key', 'The recovery key is not valid (expected 43 characters of base64url).')
  return k
}

// ---------- keys ----------
async function fingerprintDigest(master: Uint8Array): Promise<Uint8Array> {
  const buf = new Uint8Array(FINGERPRINT_DOMAIN.length + master.length)
  buf.set(FINGERPRINT_DOMAIN)
  buf.set(master, FINGERPRINT_DOMAIN.length)
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buf))
}
/** Human-readable key fingerprint: 8 groups of 4 hex digits (first 16 bytes of the digest). */
export async function keyFingerprint(master: Uint8Array): Promise<string> {
  const h = hex((await fingerprintDigest(master)).subarray(0, 16))
  return h.match(/.{4}/g)!.join('-')
}
export async function keyId(master: Uint8Array): Promise<Uint8Array> {
  return (await fingerprintDigest(master)).slice(0, 8)
}
/** The key id embedded in files, as the hex prefix of the fingerprint (no dashes). */
export const keyIdFromFingerprint = (fp: string) => fp.replace(/-/g, '').slice(0, 16)

export function randomKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32))
}

/**
 * PBKDF2-HMAC-SHA256. WebCrypto in workerd refuses > 100k iterations, so fall back to node:crypto
 * (nodejs_compat) and finally to a pure-JS implementation.
 */
export async function pbkdf2(passphrase: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const pw = new TextEncoder().encode(passphrase.normalize('NFC'))
  try {
    const base = await crypto.subtle.importKey('raw', pw, 'PBKDF2', false, ['deriveBits'])
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, 256))
  } catch {
    /* iteration cap */
  }
  try {
    const nc = (await import('node:crypto')) as typeof import('node:crypto')
    return new Uint8Array(nc.pbkdf2Sync(pw, salt, iterations, 32, 'sha256'))
  } catch {
    /* not available */
  }
  return pbkdf2Js(pw, salt, iterations)
}

// pure-JS PBKDF2-HMAC-SHA256 (single 32-byte block) with precomputed HMAC pad states
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])
const IV256 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
function compress(st: Uint32Array, w: Uint32Array) {
  for (let i = 16; i < 64; i++) {
    const a = w[i - 15], b = w[i - 2]
    const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)
    const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10)
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
  }
  let a = st[0], b = st[1], c = st[2], d = st[3], e = st[4], f = st[5], g = st[6], h = st[7]
  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
    const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K256[i] + w[i]) | 0
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
    const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0
    h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0
  }
  st[0] += a; st[1] += b; st[2] += c; st[3] += d; st[4] += e; st[5] += f; st[6] += g; st[7] += h
}
function sha256Js(data: Uint8Array): Uint8Array {
  const st = new Uint32Array(IV256)
  const len = data.length
  const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6)
  padded.set(data)
  padded[len] = 0x80
  const dv = new DataView(padded.buffer)
  dv.setUint32(padded.length - 4, len * 8)
  dv.setUint32(padded.length - 8, Math.floor((len * 8) / 2 ** 32))
  const w = new Uint32Array(64)
  for (let o = 0; o < padded.length; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4)
    compress(st, w)
  }
  const out = new Uint8Array(32)
  const ov = new DataView(out.buffer)
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, st[i])
  return out
}
function pbkdf2Js(pw: Uint8Array, salt: Uint8Array, iterations: number): Uint8Array {
  let key = pw.length > 64 ? sha256Js(pw) : pw
  const k = new Uint8Array(64)
  k.set(key)
  const padState = (x: number) => {
    const st = new Uint32Array(IV256)
    const w = new Uint32Array(64)
    for (let i = 0; i < 16; i++) w[i] = (((k[i * 4] ^ x) << 24) | ((k[i * 4 + 1] ^ x) << 16) | ((k[i * 4 + 2] ^ x) << 8) | (k[i * 4 + 3] ^ x)) >>> 0
    compress(st, w)
    return st
  }
  const inner = padState(0x36), outer = padState(0x5c)
  // HMAC(salt || INT(1)) — general path once, then the fixed 32-byte message fast path
  const hmac = (msg: Uint8Array): Uint32Array => {
    const st = new Uint32Array(inner)
    const total = 64 + msg.length
    const padded = new Uint8Array(((msg.length + 9 + 63) >> 6) << 6)
    padded.set(msg)
    padded[msg.length] = 0x80
    const dv = new DataView(padded.buffer)
    dv.setUint32(padded.length - 4, total * 8)
    const w = new Uint32Array(64)
    for (let o = 0; o < padded.length; o += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4)
      compress(st, w)
    }
    const st2 = new Uint32Array(outer)
    for (let i = 0; i < 8; i++) w[i] = st[i]
    w[8] = 0x80000000
    for (let i = 9; i < 15; i++) w[i] = 0
    w[15] = (64 + 32) * 8
    compress(st2, w)
    return st2
  }
  const first = new Uint8Array(salt.length + 4)
  first.set(salt)
  first[salt.length + 3] = 1
  let u = hmac(first)
  const acc = new Uint32Array(u)
  const w = new Uint32Array(64)
  for (let it = 1; it < iterations; it++) {
    const st = new Uint32Array(inner)
    for (let i = 0; i < 8; i++) w[i] = u[i]
    w[8] = 0x80000000
    for (let i = 9; i < 15; i++) w[i] = 0
    w[15] = (64 + 32) * 8
    compress(st, w)
    const st2 = new Uint32Array(outer)
    for (let i = 0; i < 8; i++) w[i] = st[i]
    w[8] = 0x80000000
    for (let i = 9; i < 15; i++) w[i] = 0
    w[15] = (64 + 32) * 8
    compress(st2, w)
    u = st2
    for (let i = 0; i < 8; i++) acc[i] ^= u[i]
  }
  const out = new Uint8Array(32)
  const ov = new DataView(out.buffer)
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, acc[i])
  key = out
  return key
}

async function fileKey(master: Uint8Array, fileSalt: Uint8Array): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: fileSalt, info: FILE_KEY_INFO }, ikm, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ])
}

// ---------- header ----------
export function encodeHeader(h: Omit<ClbakHeader, 'raw' | 'version'>): Uint8Array {
  const b = new Uint8Array(HEADER_LEN)
  const dv = new DataView(b.buffer)
  b.set(MAGIC, 0)
  b[6] = VERSION
  b[7] = h.mode
  dv.setUint32(8, h.chunkSize)
  dv.setUint32(12, h.iterations)
  b.set(h.kdfSalt, 16)
  b.set(h.fileSalt, 32)
  b.set(h.keyId, 48)
  b.set(h.noncePrefix, 56)
  return b
}

export function parseHeader(b: Uint8Array): ClbakHeader {
  if (b.length < HEADER_LEN || !eq(b.subarray(0, 6), MAGIC)) throw new ClbakError('format', 'Not a Cloudleaf backup (.clbak) file.')
  if (b[6] !== VERSION) throw new ClbakError('format', `Unsupported .clbak version ${b[6]}.`)
  const dv = new DataView(b.buffer, b.byteOffset, HEADER_LEN)
  const h: ClbakHeader = {
    version: b[6],
    mode: b[7],
    chunkSize: dv.getUint32(8),
    iterations: dv.getUint32(12),
    kdfSalt: b.slice(16, 32),
    fileSalt: b.slice(32, 48),
    keyId: b.slice(48, 56),
    noncePrefix: b.slice(56, 64),
    raw: b.slice(0, HEADER_LEN),
  }
  if (h.mode !== MODE_STORED && h.mode !== MODE_PASSPHRASE) throw new ClbakError('format', 'Unknown key mode in .clbak header.')
  if (h.chunkSize < 1024 || h.chunkSize > 64 * 1024 * 1024) throw new ClbakError('format', 'Invalid chunk size in .clbak header.')
  if (h.mode === MODE_PASSPHRASE && (h.iterations < 100_000 || h.iterations > 10_000_000)) throw new ClbakError('format', 'Invalid KDF parameters in .clbak header.')
  if (b.subarray(64, 80).some(x => x !== 0)) throw new ClbakError('format', 'Invalid .clbak header.')
  return h
}

function nonce(prefix: Uint8Array, counter: number): Uint8Array {
  const n = new Uint8Array(12)
  n.set(prefix, 0)
  new DataView(n.buffer).setUint32(8, counter)
  return n
}
function aad(header: Uint8Array, final: boolean): Uint8Array {
  const a = new Uint8Array(HEADER_LEN + 1)
  a.set(header)
  a[HEADER_LEN] = final ? 1 : 0
  return a
}

// ---------- writer ----------
export interface WriterKey {
  mode: typeof MODE_STORED | typeof MODE_PASSPHRASE
  master: Uint8Array
  /** passphrase mode: the salt/iterations that produced `master` */
  kdfSalt?: Uint8Array
  iterations?: number
}

/** Push-based encryptor. `push`/`finish` return ciphertext pieces to forward (header first). */
export class ClbakWriter {
  private buf: Uint8Array
  private fill = 0
  private counter = 0
  private headerSent = false
  private finished = false
  bytesIn = 0
  bytesOut = 0

  private constructor(
    private key: CryptoKey,
    readonly header: Uint8Array,
    private prefix: Uint8Array,
    readonly chunkSize: number,
  ) {
    this.buf = new Uint8Array(chunkSize)
  }

  static async create(k: WriterKey, chunkSize = DEFAULT_CHUNK): Promise<ClbakWriter> {
    if (k.master.length !== 32) throw new Error('master key must be 32 bytes')
    const fileSalt = crypto.getRandomValues(new Uint8Array(16))
    const prefix = crypto.getRandomValues(new Uint8Array(8))
    const header = encodeHeader({
      mode: k.mode,
      chunkSize,
      iterations: k.mode === MODE_PASSPHRASE ? k.iterations! : 0,
      kdfSalt: k.mode === MODE_PASSPHRASE ? k.kdfSalt! : new Uint8Array(16),
      fileSalt,
      keyId: await keyId(k.master),
      noncePrefix: prefix,
    })
    return new ClbakWriter(await fileKey(k.master, fileSalt), header, prefix, chunkSize)
  }

  private async seal(final: boolean): Promise<Uint8Array> {
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce(this.prefix, this.counter), additionalData: aad(this.header, final), tagLength: 128 }, this.key, this.buf.subarray(0, this.fill)),
    )
    this.counter++
    if (this.counter > 0xffffffff) throw new Error('backup too large')
    this.fill = 0
    this.bytesOut += ct.length
    return ct
  }

  private start(out: Uint8Array[]) {
    if (!this.headerSent) {
      this.headerSent = true
      this.bytesOut += HEADER_LEN
      out.push(this.header)
    }
  }

  async push(data: Uint8Array): Promise<Uint8Array[]> {
    if (this.finished) throw new Error('writer finished')
    const out: Uint8Array[] = []
    this.start(out)
    this.bytesIn += data.length
    let off = 0
    while (off < data.length) {
      // a full buffer is only sealed (non-final) once we know more data follows
      if (this.fill === this.chunkSize) out.push(await this.seal(false))
      const n = Math.min(this.chunkSize - this.fill, data.length - off)
      this.buf.set(data.subarray(off, off + n), this.fill)
      this.fill += n
      off += n
    }
    return out
  }

  async finish(): Promise<Uint8Array[]> {
    const out: Uint8Array[] = []
    this.start(out)
    out.push(await this.seal(true))
    this.finished = true
    return out
  }

  /** Ciphertext size for a given plaintext size. */
  static sizeFor(plain: number, chunkSize = DEFAULT_CHUNK) {
    const chunks = Math.max(1, Math.ceil(plain / chunkSize))
    return HEADER_LEN + plain + chunks * TAG_LEN
  }
}

// ---------- reader ----------
/** Resolve the master key for a parsed header (unwrap the stored key, run PBKDF2, …). */
export type KeyResolver = (h: ClbakHeader) => Promise<Uint8Array>

/** Push-based decryptor with one-chunk lookahead (a chunk is final iff nothing follows it). */
export class ClbakReader {
  header: ClbakHeader | null = null
  private key: CryptoKey | null = null
  private pending: Uint8Array[] = []
  private pendingLen = 0
  private counter = 0
  private done = false
  bytesOut = 0

  constructor(private resolveKey: KeyResolver) {}

  private take(n: number): Uint8Array {
    const out = new Uint8Array(n)
    let o = 0
    while (o < n) {
      const p = this.pending[0]
      const k = Math.min(p.length, n - o)
      out.set(p.subarray(0, k), o)
      o += k
      if (k === p.length) this.pending.shift()
      else this.pending[0] = p.subarray(k)
    }
    this.pendingLen -= n
    return out
  }

  private async open(ct: Uint8Array, final: boolean): Promise<Uint8Array> {
    try {
      const pt = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: nonce(this.header!.noncePrefix, this.counter), additionalData: aad(this.header!.raw, final), tagLength: 128 },
          this.key!,
          ct,
        ),
      )
      this.counter++
      this.bytesOut += pt.length
      return pt
    } catch {
      if (final) throw new ClbakError('truncated', 'The backup is incomplete or was modified (final chunk failed authentication).')
      throw new ClbakError('tampered', `The backup was modified or corrupted (chunk ${this.counter} failed authentication).`)
    }
  }

  private async ensureHeader(): Promise<boolean> {
    if (this.header) return true
    if (this.pendingLen < HEADER_LEN) return false
    const h = parseHeader(this.take(HEADER_LEN))
    const master = await this.resolveKey(h)
    if (!eq(await keyId(master), h.keyId)) {
      throw new ClbakError('wrong-key', h.mode === MODE_PASSPHRASE ? 'Wrong passphrase for this backup.' : 'This backup was encrypted with a different key.')
    }
    this.key = await fileKey(master, h.fileSalt)
    this.header = h
    return true
  }

  async push(data: Uint8Array): Promise<Uint8Array[]> {
    if (this.done) throw new ClbakError('format', 'Unexpected data after the end of the backup.')
    if (data.length) {
      this.pending.push(data)
      this.pendingLen += data.length
    }
    const out: Uint8Array[] = []
    if (!(await this.ensureHeader())) return out
    const full = this.header!.chunkSize + TAG_LEN
    while (this.pendingLen > full) out.push(await this.open(this.take(full), false))
    return out
  }

  async finish(): Promise<Uint8Array[]> {
    if (!(await this.ensureHeader())) throw new ClbakError('truncated', 'The backup file is truncated (no header).')
    const full = this.header!.chunkSize + TAG_LEN
    if (this.pendingLen < TAG_LEN || this.pendingLen > full) throw new ClbakError('truncated', 'The backup file is truncated.')
    const out = [await this.open(this.take(this.pendingLen), true)]
    this.done = true
    return out
  }
}

/** Convenience (tests, small inputs): encrypt a whole buffer. */
export async function encryptAll(k: WriterKey, plain: Uint8Array, chunkSize = DEFAULT_CHUNK): Promise<Uint8Array> {
  const w = await ClbakWriter.create(k, chunkSize)
  return concat([...(await w.push(plain)), ...(await w.finish())])
}
export async function decryptAll(resolve: KeyResolver, ct: Uint8Array, feed = 65536): Promise<Uint8Array> {
  const r = new ClbakReader(resolve)
  const parts: Uint8Array[] = []
  for (let o = 0; o < ct.length; o += feed) parts.push(...(await r.push(ct.subarray(o, o + feed))))
  parts.push(...(await r.finish()))
  return concat(parts)
}
export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

/** Key resolver for a known master key or passphrase (restore with a user-supplied secret). */
export function secretResolver(secret: { key?: Uint8Array; passphrase?: string; stored?: Uint8Array }): KeyResolver {
  return async h => {
    if (h.mode === MODE_PASSPHRASE) {
      if (secret.passphrase == null) throw new ClbakError('wrong-key', 'This backup is protected by a passphrase; enter the passphrase.')
      return pbkdf2(secret.passphrase, h.kdfSalt, h.iterations)
    }
    const k = secret.key ?? secret.stored
    if (!k) throw new ClbakError('wrong-key', 'This backup was encrypted with a recovery key; enter the recovery key.')
    return k
  }
}
