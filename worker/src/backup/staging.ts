/**
 * R2 staging for streamed backups: a multipart upload fed with arbitrary-size chunks (buffered into equal
 * STAGING_PART parts, as R2 requires), hashing the whole object and fixed-size "GitHub parts" with SHA-256
 * on the fly. Memory use is one staging part.
 */
import { GITHUB_PART, STAGING_PART } from './env'
import { hex } from './format'
import type { PartInfo } from './store'

class Sha256 {
  private ds = new crypto.DigestStream('SHA-256')
  private w = this.ds.getWriter()
  async write(b: Uint8Array) {
    if (b.length) await this.w.write(b)
  }
  async digest(): Promise<string> {
    await this.w.close()
    return hex(new Uint8Array(await this.ds.digest))
  }
}

export class StagingSink {
  private upload: R2MultipartUpload | null = null
  private uploaded: R2UploadedPart[] = []
  private buf: Uint8Array
  private fill = 0
  private whole = new Sha256()
  private part = new Sha256()
  private partStart = 0
  private parts: PartInfo[] = []
  size = 0

  constructor(
    private bucket: R2Bucket,
    readonly key: string,
    private partSize = STAGING_PART,
    private splitSize = GITHUB_PART,
  ) {
    this.buf = new Uint8Array(partSize)
  }

  private async flushPart() {
    if (!this.fill) return
    this.upload ??= await this.bucket.createMultipartUpload(this.key)
    const n = this.uploaded.length + 1
    this.uploaded.push(await this.upload.uploadPart(n, this.buf.slice(0, this.fill)))
    this.fill = 0
  }

  private async hashSplit(b: Uint8Array) {
    let off = 0
    while (off < b.length) {
      const room = this.splitSize - (this.size + off - this.partStart)
      const n = Math.min(room, b.length - off)
      const piece = b.subarray(off, off + n)
      await this.whole.write(piece)
      await this.part.write(piece)
      off += n
      if (this.size + off - this.partStart === this.splitSize) {
        this.parts.push({ name: '', offset: this.partStart, size: this.splitSize, sha256: await this.part.digest() })
        this.part = new Sha256()
        this.partStart += this.splitSize
      }
    }
  }

  async write(b: Uint8Array) {
    if (!b.length) return
    await this.hashSplit(b)
    this.size += b.length
    let off = 0
    while (off < b.length) {
      const n = Math.min(this.partSize - this.fill, b.length - off)
      this.buf.set(b.subarray(off, off + n), this.fill)
      this.fill += n
      off += n
      if (this.fill === this.partSize) await this.flushPart()
    }
  }

  /** Finish the object. Returns total size, sha256 and the GitHub split parts (names left empty). */
  async complete(): Promise<{ size: number; sha256: string; parts: PartInfo[] }> {
    if (this.size > this.partStart || this.parts.length === 0) {
      this.parts.push({ name: '', offset: this.partStart, size: this.size - this.partStart, sha256: await this.part.digest() })
    }
    const sha256 = await this.whole.digest()
    if (!this.upload) {
      // small object: single put
      await this.bucket.put(this.key, this.buf.slice(0, this.fill))
    } else {
      await this.flushPart()
      await this.upload.complete(this.uploaded)
    }
    this.buf = new Uint8Array(0)
    return { size: this.size, sha256, parts: this.parts }
  }

  async abort() {
    try {
      await this.upload?.abort()
    } catch {
      /* already gone */
    }
    this.buf = new Uint8Array(0)
  }
}

/** Read an R2 object as a stream of Uint8Array chunks (optionally a byte range). */
export async function* readChunks(bucket: R2Bucket, key: string, range?: { offset: number; length: number }): AsyncGenerator<Uint8Array> {
  const obj = await bucket.get(key, range ? { range } : undefined)
  if (!obj) throw new Error(`staging object missing: ${key}`)
  const reader = obj.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    if (value?.length) yield value
  }
}

export async function readRange(bucket: R2Bucket, key: string, offset: number, length: number): Promise<Uint8Array> {
  if (length === 0) return new Uint8Array(0)
  const obj = await bucket.get(key, { range: { offset, length } })
  if (!obj) throw new Error(`staging object missing: ${key}`)
  return new Uint8Array(await obj.arrayBuffer())
}
