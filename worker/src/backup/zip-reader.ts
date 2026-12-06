/**
 * Random-access zip reader over an R2 object (range reads), driven by the central directory — works with
 * fflate's streamed entries (data descriptors, sizes only in the central directory). No ZIP64 (archives < 4 GB).
 */
import { inflateSync } from 'fflate'
import { readRange } from './staging'

export interface ZipEntry {
  name: string
  method: number
  compressedSize: number
  size: number
  localOffset: number
}

const td = new TextDecoder()

export class ZipReader {
  private constructor(
    private bucket: R2Bucket,
    private key: string,
    readonly entries: Map<string, ZipEntry>,
  ) {}

  static async open(bucket: R2Bucket, key: string): Promise<ZipReader> {
    const head = await bucket.head(key)
    if (!head) throw new Error('archive missing')
    const size = head.size
    const tailLen = Math.min(size, 65_557)
    const tail = await readRange(bucket, key, size - tailLen, tailLen)
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
        eocd = i
        break
      }
    }
    if (eocd < 0) throw new Error('The decrypted backup is not a valid zip archive.')
    const dv = new DataView(tail.buffer, tail.byteOffset + eocd)
    const count = dv.getUint16(10, true)
    const cdSize = dv.getUint32(12, true)
    const cdOffset = dv.getUint32(16, true)
    if (cdOffset === 0xffffffff || count === 0xffff) throw new Error('ZIP64 archives are not supported.')
    const cd = await readRange(bucket, key, cdOffset, cdSize)
    const cv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength)
    const entries = new Map<string, ZipEntry>()
    let o = 0
    for (let i = 0; i < count; i++) {
      if (cv.getUint32(o, true) !== 0x02014b50) throw new Error('Corrupt zip central directory.')
      const method = cv.getUint16(o + 10, true)
      const compressedSize = cv.getUint32(o + 20, true)
      const usize = cv.getUint32(o + 24, true)
      const n = cv.getUint16(o + 28, true)
      const m = cv.getUint16(o + 30, true)
      const k = cv.getUint16(o + 32, true)
      const localOffset = cv.getUint32(o + 42, true)
      const name = td.decode(cd.subarray(o + 46, o + 46 + n))
      entries.set(name, { name, method, compressedSize, size: usize, localOffset })
      o += 46 + n + m + k
    }
    return new ZipReader(bucket, key, entries)
  }

  private async dataOffset(e: ZipEntry): Promise<number> {
    const lh = await readRange(this.bucket, this.key, e.localOffset, 30)
    const dv = new DataView(lh.buffer, lh.byteOffset, 30)
    if (dv.getUint32(0, true) !== 0x04034b50) throw new Error(`Corrupt zip entry ${e.name}`)
    return e.localOffset + 30 + dv.getUint16(26, true) + dv.getUint16(28, true)
  }

  has(name: string) {
    return this.entries.has(name)
  }

  /** Whole entry in memory (docs, json). */
  async bytes(name: string): Promise<Uint8Array> {
    const e = this.entries.get(name)
    if (!e) throw new Error(`Missing archive entry ${name}`)
    const raw = await readRange(this.bucket, this.key, await this.dataOffset(e), e.compressedSize)
    if (e.method === 0) return raw
    if (e.method === 8) return e.size === 0 ? new Uint8Array(0) : inflateSync(raw, { out: new Uint8Array(e.size) })
    throw new Error(`Unsupported zip compression method ${e.method}`)
  }

  async json<T>(name: string): Promise<T> {
    return JSON.parse(td.decode(await this.bytes(name))) as T
  }

  /** Streamed entry (large binaries). */
  async stream(name: string): Promise<ReadableStream<Uint8Array>> {
    const e = this.entries.get(name)
    if (!e) throw new Error(`Missing archive entry ${name}`)
    const off = await this.dataOffset(e)
    if (e.compressedSize === 0) return new Blob([]).stream()
    const obj = await this.bucket.get(this.key, { range: { offset: off, length: e.compressedSize } })
    if (!obj) throw new Error('archive missing')
    if (e.method === 0) return obj.body
    if (e.method === 8) return obj.body.pipeThrough(new DecompressionStream('deflate-raw')) as ReadableStream<Uint8Array>
    throw new Error(`Unsupported zip compression method ${e.method}`)
  }
}
