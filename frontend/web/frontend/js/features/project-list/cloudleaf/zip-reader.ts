/**
 * Cloudleaf: random-access zip reader for the browser-side project import.
 *
 * Reads the central directory from the end of the File (zip64 aware), then inflates one entry at a
 * time from `File.slice()` with the native DecompressionStream('deflate-raw'). Only the current
 * entry is held in memory, so zips far larger than the Worker's request/memory limits can be
 * imported file-by-file. No dependencies (also unit-tested from worker/test/api).
 */

export class ZipFormatError extends Error {
  name = 'ZipFormatError'
}

export type ZipEntry = {
  path: string
  isDirectory: boolean
  method: number
  flags: number
  compressedSize: number
  size: number
  localHeaderOffset: number
}

const SIG_EOCD = 0x06054b50
const SIG_ZIP64_LOCATOR = 0x07064b50
const SIG_ZIP64_EOCD = 0x06064b50
const SIG_CENTRAL = 0x02014b50
const SIG_LOCAL = 0x04034b50

async function view(file: Blob, start: number, end: number): Promise<DataView> {
  if (start < 0 || end > file.size || start > end) {
    throw new ZipFormatError('corrupt zip (offset out of range)')
  }
  return new DataView(await file.slice(start, end).arrayBuffer())
}

function decodeName(bytes: Uint8Array, utf8Flag: boolean): string {
  try {
    return new TextDecoder('utf-8', { fatal: !utf8Flag, ignoreBOM: false }).decode(bytes)
  } catch {
    // legacy (CP437-ish) names that are not valid UTF-8: latin1 is close enough for ASCII-heavy names
    let s = ''
    for (const b of bytes) s += String.fromCharCode(b)
    return s
  }
}

export function zipSupportedInBrowser(): boolean {
  if (typeof DecompressionStream === 'undefined') return false
  try {
    // eslint-disable-next-line no-new
    new DecompressionStream('deflate-raw')
    return true
  } catch {
    return false
  }
}

/** List the entries of a zip file from its central directory. */
export async function readZipDirectory(file: Blob): Promise<ZipEntry[]> {
  if (file.size < 22) throw new ZipFormatError('not a zip file')
  const tailStart = Math.max(0, file.size - (22 + 0xffff))
  const tail = await view(file, tailStart, file.size)
  let eocd = -1
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === SIG_EOCD) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new ZipFormatError('not a zip file')
  let count = tail.getUint16(eocd + 10, true)
  let cdSize = tail.getUint32(eocd + 12, true)
  let cdOffset = tail.getUint32(eocd + 16, true)
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20
    if (loc < 0 || tail.getUint32(loc, true) !== SIG_ZIP64_LOCATOR) {
      throw new ZipFormatError('corrupt zip64 archive')
    }
    const z64 = Number(tail.getBigUint64(loc + 8, true))
    const z = await view(file, z64, z64 + 56)
    if (z.getUint32(0, true) !== SIG_ZIP64_EOCD) {
      throw new ZipFormatError('corrupt zip64 archive')
    }
    count = Number(z.getBigUint64(32, true))
    cdSize = Number(z.getBigUint64(40, true))
    cdOffset = Number(z.getBigUint64(48, true))
  }
  const cd = await view(file, cdOffset, cdOffset + cdSize)
  const bytes = new Uint8Array(cd.buffer, cd.byteOffset, cd.byteLength)
  const entries: ZipEntry[] = []
  let p = 0
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.byteLength || cd.getUint32(p, true) !== SIG_CENTRAL) {
      throw new ZipFormatError('corrupt zip central directory')
    }
    const flags = cd.getUint16(p + 8, true)
    const method = cd.getUint16(p + 10, true)
    let compressedSize = cd.getUint32(p + 20, true)
    let size = cd.getUint32(p + 24, true)
    const nameLen = cd.getUint16(p + 28, true)
    const extraLen = cd.getUint16(p + 30, true)
    const commentLen = cd.getUint16(p + 32, true)
    let localHeaderOffset = cd.getUint32(p + 42, true)
    const path = decodeName(bytes.subarray(p + 46, p + 46 + nameLen), (flags & 0x800) !== 0)
    let e = p + 46 + nameLen
    const extraEnd = e + extraLen
    while (e + 4 <= extraEnd) {
      const id = cd.getUint16(e, true)
      const len = cd.getUint16(e + 2, true)
      if (id === 0x0001) {
        let q = e + 4
        if (size === 0xffffffff) {
          size = Number(cd.getBigUint64(q, true))
          q += 8
        }
        if (compressedSize === 0xffffffff) {
          compressedSize = Number(cd.getBigUint64(q, true))
          q += 8
        }
        if (localHeaderOffset === 0xffffffff) {
          localHeaderOffset = Number(cd.getBigUint64(q, true))
        }
      }
      e += 4 + len
    }
    entries.push({
      path,
      isDirectory: path.endsWith('/'),
      method,
      flags,
      compressedSize,
      size,
      localHeaderOffset,
    })
    p = extraEnd + commentLen
  }
  return entries
}

/** The uncompressed content of one entry. */
export async function readZipEntry(file: Blob, entry: ZipEntry): Promise<Blob> {
  if (entry.flags & 0x1) {
    throw new ZipFormatError(`${entry.path}: encrypted zip entries are not supported`)
  }
  const h = await view(file, entry.localHeaderOffset, entry.localHeaderOffset + 30)
  if (h.getUint32(0, true) !== SIG_LOCAL) {
    throw new ZipFormatError(`${entry.path}: corrupt local header`)
  }
  const start =
    entry.localHeaderOffset + 30 + h.getUint16(26, true) + h.getUint16(28, true)
  if (start + entry.compressedSize > file.size) {
    throw new ZipFormatError(`${entry.path}: truncated zip`)
  }
  const raw = file.slice(start, start + entry.compressedSize)
  let out: Blob
  if (entry.method === 0) {
    out = raw
  } else if (entry.method === 8) {
    const stream = raw
      .stream()
      .pipeThrough(
        new DecompressionStream('deflate-raw') as any
      )
    out = await new Response(stream as ReadableStream).blob()
  } else {
    throw new ZipFormatError(
      `${entry.path}: unsupported compression method ${entry.method}`
    )
  }
  if (out.size !== entry.size) {
    throw new ZipFormatError(`${entry.path}: size mismatch (corrupt zip)`)
  }
  return out
}

// FileTypeManager / fileIgnorePattern (as in worker/src/api/names.ts shouldIgnorePath)
const IGNORED_DIRS = ['__MACOSX', '.git', '.texpadtmp', '.R', '.venv', 'venv']
const IGNORED_EXT =
  /\.(dvi|aux|log|toc|out|pdfsync|synctex|synctex\(busy\)|fdb_latexmk|fls|nlo|ind|glo|gls|glg|bbl|blg|doc|docx|gz|swp)$/

export function shouldIgnoreZipPath(path: string): boolean {
  const parts = path.split('/').filter(Boolean)
  if (parts.some(p => IGNORED_DIRS.includes(p))) return true
  const base = (parts[parts.length - 1] ?? '').toLowerCase()
  if (base.startsWith('.') && base !== '.latexmkrc') return true
  return IGNORED_EXT.test(base)
}

/**
 * Files to import: no directories / ignored paths, a single common top-level folder stripped
 * (ArchiveManager.findTopLevelDirectory). Returns [entry, relative path] pairs sorted by path.
 */
export function importableEntries(
  entries: ZipEntry[]
): Array<{ entry: ZipEntry; path: string }> {
  const files = entries.filter(
    e => !e.isDirectory && !shouldIgnoreZipPath(e.path)
  )
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\/+/, '')
  const paths = files.map(e => norm(e.path))
  const tops = new Set(paths.map(p => p.split('/')[0]))
  const prefix =
    tops.size === 1 && paths.every(p => p.includes('/')) ? [...tops][0] + '/' : ''
  return files
    .map((entry, i) => ({ entry, path: paths[i].slice(prefix.length) }))
    .filter(x => x.path !== '')
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}
