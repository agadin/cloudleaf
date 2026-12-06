import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { strToU8, unzipSync } from 'fflate'
import {
  ClbakError,
  ClbakReader,
  ClbakWriter,
  concat,
  decryptAll,
  encryptAll,
  HEADER_LEN,
  keyFingerprint,
  MODE_PASSPHRASE,
  MODE_STORED,
  parseRecoveryKey,
  pbkdf2,
  b64url,
  randomKey,
  secretResolver,
  TAG_LEN,
  hex,
} from '../../src/backup/format'
import { unwrapBackupKey, wrapBackupKey } from '../../src/backup/keys'
import { StagingSink } from '../../src/backup/staging'
import { ZipReader } from '../../src/backup/zip-reader'
import { StreamingZip } from '../../src/api/projects-lib'
import type { BackupEnv } from '../../src/backup/env'
import { binary } from './helpers'

const C = 1024
const key = randomKey()
const stored = { mode: MODE_STORED, master: key } as const
const resolve = secretResolver({ key })

async function sha256hex(b: Uint8Array) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', b)))
}

async function expectErr(p: Promise<unknown>, kind: ClbakError['kind'] | Array<ClbakError['kind']>) {
  const e = await p.then(
    () => null,
    e => e,
  )
  expect(e).toBeInstanceOf(ClbakError)
  expect([kind].flat()).toContain((e as ClbakError).kind)
}

describe('.clbak format', () => {
  it('round-trips all size edge cases with any feed size', async () => {
    for (const size of [0, 1, C - 1, C, C + 1, 3 * C, 3 * C + 17]) {
      const plain = binary(size + 1, size)
      const ct = await encryptAll(stored, plain, C)
      expect(ct.length).toBe(ClbakWriter.sizeFor(size, C))
      for (const feed of [1, 7, C, C + TAG_LEN, 100_000]) {
        expect(await decryptAll(resolve, ct, feed)).toEqual(plain)
      }
    }
  })

  it('streams: writer output pieces never exceed one chunk, reader holds one chunk of lookahead', async () => {
    const w = await ClbakWriter.create(stored, C)
    const pieces: Uint8Array[] = []
    for (let i = 0; i < 50; i++) pieces.push(...(await w.push(binary(i, 333))))
    pieces.push(...(await w.finish()))
    expect(Math.max(...pieces.map(p => p.length))).toBe(C + TAG_LEN)
    expect(pieces[0].length).toBe(HEADER_LEN)
    const r = new ClbakReader(resolve)
    let out = 0
    for (const p of pieces) for (const x of await r.push(p)) out += x.length
    for (const x of await r.finish()) out += x.length
    expect(out).toBe(50 * 333)
  })

  it('is randomized per file (salt + nonce prefix)', async () => {
    const a = await encryptAll(stored, strToU8('same'), C)
    const b = await encryptAll(stored, strToU8('same'), C)
    expect(hex(a)).not.toBe(hex(b))
  })

  it('detects tampering of any ciphertext byte, header field, reordering and extension', async () => {
    const plain = binary(9, 4 * C + 5)
    const ct = await encryptAll(stored, plain, C)
    const flip = (i: number) => {
      const x = ct.slice()
      x[i] ^= 1
      return x
    }
    await expectErr(decryptAll(resolve, flip(HEADER_LEN + 10)), 'tampered') // chunk 0
    await expectErr(decryptAll(resolve, flip(HEADER_LEN + 2 * (C + TAG_LEN) + 3)), 'tampered') // chunk 2
    await expectErr(decryptAll(resolve, flip(ct.length - 1)), 'truncated') // final tag
    await expectErr(decryptAll(resolve, flip(33)), 'tampered') // file salt → wrong file key
    await expectErr(decryptAll(resolve, flip(57)), 'tampered') // nonce prefix
    await expectErr(decryptAll(resolve, flip(50)), 'wrong-key') // key id
    await expectErr(decryptAll(resolve, flip(70)), 'format') // reserved
    // swap chunks 0 and 1
    const swapped = ct.slice()
    const c0 = ct.slice(HEADER_LEN, HEADER_LEN + C + TAG_LEN)
    const c1 = ct.slice(HEADER_LEN + C + TAG_LEN, HEADER_LEN + 2 * (C + TAG_LEN))
    swapped.set(c1, HEADER_LEN)
    swapped.set(c0, HEADER_LEN + C + TAG_LEN)
    await expectErr(decryptAll(resolve, swapped), 'tampered')
    // appended garbage / duplicated final chunk
    await expectErr(decryptAll(resolve, concat([ct, ct.slice(ct.length - 21)])), ['tampered', 'truncated'])
  })

  it('detects truncation, including exactly at a chunk boundary', async () => {
    const plain = binary(3, 4 * C)
    const ct = await encryptAll(stored, plain, C)
    await expectErr(decryptAll(resolve, ct.slice(0, HEADER_LEN + 2 * (C + TAG_LEN))), 'truncated')
    await expectErr(decryptAll(resolve, ct.slice(0, ct.length - 1)), 'truncated')
    await expectErr(decryptAll(resolve, ct.slice(0, HEADER_LEN + 5)), 'truncated')
    await expectErr(decryptAll(resolve, ct.slice(0, 40)), 'truncated')
  })

  it('rejects a wrong key before decrypting and validates recovery keys', async () => {
    const ct = await encryptAll(stored, strToU8('hello'), C)
    await expectErr(decryptAll(secretResolver({ key: randomKey() }), ct), 'wrong-key')
    expect(parseRecoveryKey(` ${b64url(key)}\n`)).toEqual(key)
    expect(() => parseRecoveryKey('abc')).toThrow(ClbakError)
    await expectErr(decryptAll(secretResolver({ passphrase: 'x' }), ct), 'wrong-key')
  })

  it('PBKDF2-SHA256 matches RFC 7914 test vectors (pure-JS fallback included) and passphrase mode round-trips', async () => {
    const salt = strToU8('salt')
    expect(hex(await pbkdf2('password', salt, 1))).toBe('120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b')
    expect(hex(await pbkdf2('password', salt, 4096))).toBe('c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a')
    const kdfSalt = crypto.getRandomValues(new Uint8Array(16))
    const t0 = Date.now()
    const master = await pbkdf2('correct horse battery staple', kdfSalt, 600_000)
    const ms = Date.now() - t0
    expect(ms).toBeLessThan(20_000)
    const ct = await encryptAll({ mode: MODE_PASSPHRASE, master, kdfSalt, iterations: 600_000 }, strToU8('secret project'), C)
    expect(ct[7]).toBe(MODE_PASSPHRASE)
    expect(new DataView(ct.buffer).getUint32(12)).toBe(600_000)
    expect(new TextDecoder().decode(await decryptAll(secretResolver({ passphrase: 'correct horse battery staple' }), ct))).toBe('secret project')
    await expectErr(decryptAll(secretResolver({ passphrase: 'wrong horse' }), ct), 'wrong-key')
  })

  it('fingerprints are stable and formatted', async () => {
    const fp = await keyFingerprint(key)
    expect(fp).toMatch(/^([0-9a-f]{4}-){7}[0-9a-f]{4}$/)
    expect(await keyFingerprint(key)).toBe(fp)
    expect(await keyFingerprint(randomKey())).not.toBe(fp)
  })
})

describe('stored key wrapping', () => {
  const e = env as unknown as BackupEnv
  it('wraps with BACKUP_KEY_WRAP, falls back to GITHUB_TOKEN_KEY, binds the user id', async () => {
    const w = await wrapBackupKey(e, 'u1', key)
    expect(w.startsWith('v1.w.')).toBe(true)
    expect(await unwrapBackupKey(e, 'u1', w)).toEqual(key)
    await expect(unwrapBackupKey(e, 'u2', w)).rejects.toThrow()
    const noWrap = { ...e, BACKUP_KEY_WRAP: undefined } as BackupEnv
    const g = await wrapBackupKey(noWrap, 'u1', key)
    expect(g.startsWith('v1.g.')).toBe(true)
    // still readable after BACKUP_KEY_WRAP is configured later
    expect(await unwrapBackupKey(e, 'u1', g)).toEqual(key)
    await expect(wrapBackupKey({ ...noWrap, GITHUB_TOKEN_KEY: undefined } as BackupEnv, 'u1', key)).rejects.toThrow(/BACKUP_KEY_WRAP/)
  })
})

describe('R2 staging + part splitting', () => {
  it('splits into fixed-size parts with per-part and whole sha256, small object path', async () => {
    const data = binary(5, 100_003)
    const sink = new StagingSink(env.BLOBS, 'test/split-small', 5 * 1024 * 1024, 30_000)
    for (let o = 0; o < data.length; o += 7777) await sink.write(data.subarray(o, o + 7777))
    const res = await sink.complete()
    expect(res.size).toBe(data.length)
    expect(res.sha256).toBe(await sha256hex(data))
    expect(res.parts.map(p => p.size)).toEqual([30_000, 30_000, 30_000, 10_003])
    for (const p of res.parts) expect(p.sha256).toBe(await sha256hex(data.subarray(p.offset, p.offset + p.size)))
    expect(new Uint8Array(await (await env.BLOBS.get('test/split-small'))!.arrayBuffer())).toEqual(data)
  })

  it('exact multiple of the part size gives no empty trailing part; multipart path for > 1 staging part', async () => {
    const part = 5 * 1024 * 1024
    const data = binary(6, 2 * part + 12_345)
    const sink = new StagingSink(env.BLOBS, 'test/split-big', part, part)
    for (let o = 0; o < data.length; o += 1_000_003) await sink.write(data.subarray(o, o + 1_000_003))
    const res = await sink.complete()
    expect(res.parts.map(p => p.size)).toEqual([part, part, 12_345])
    const got = new Uint8Array(await (await env.BLOBS.get('test/split-big'))!.arrayBuffer())
    expect(got.length).toBe(data.length)
    expect(await sha256hex(got)).toBe(res.sha256)

    const exact = new StagingSink(env.BLOBS, 'test/split-exact', part, 1000)
    await exact.write(binary(7, 3000))
    expect((await exact.complete()).parts.map(p => p.size)).toEqual([1000, 1000, 1000])
  })
})

describe('zip reader', () => {
  it('reads streamed fflate archives (data descriptors) by central directory', async () => {
    const chunks: Uint8Array[] = []
    const zip = new StreamingZip(async c => void (c.length && chunks.push(c)))
    await zip.addBytes('a/doc.tex', strToU8('\\documentclass{article}\n'.repeat(100)))
    await zip.addStream('a/img.png', new Blob([binary(1, 70_000)]).stream())
    await zip.addBytes('empty.txt', new Uint8Array(0))
    await zip.addBytes('ünïcode/ß.tex', strToU8('x'))
    await zip.end()
    const bytes = concat(chunks)
    await env.BLOBS.put('test/zip', bytes)
    const r = await ZipReader.open(env.BLOBS, 'test/zip')
    expect([...r.entries.keys()].sort()).toEqual(Object.keys(unzipSync(bytes)).sort())
    expect(new TextDecoder().decode(await r.bytes('a/doc.tex'))).toBe('\\documentclass{article}\n'.repeat(100))
    expect(await r.bytes('empty.txt')).toEqual(new Uint8Array(0))
    expect(new TextDecoder().decode(await r.bytes('ünïcode/ß.tex'))).toBe('x')
    const s = await r.stream('a/img.png')
    expect(new Uint8Array(await new Response(s).arrayBuffer())).toEqual(binary(1, 70_000))
  })
})
