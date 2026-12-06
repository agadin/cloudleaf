// The browser-side zip reader used by "Upload project (.zip)" for large zips
// (frontend/web/frontend/js/features/project-list/cloudleaf/zip-reader.ts). It only needs Blob and
// DecompressionStream, which workerd provides, so it is tested here against fflate-made zips.
import { strToU8, zipSync, Zip, ZipDeflate, ZipPassThrough } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  importableEntries,
  readZipDirectory,
  readZipEntry,
  shouldIgnoreZipPath,
  zipSupportedInBrowser,
  ZipFormatError,
} from '../../../frontend/web/frontend/js/features/project-list/cloudleaf/zip-reader'

const bytesOf = async (b: Blob) => new Uint8Array(await b.arrayBuffer())

function noise(n: number) {
  const out = new Uint8Array(n)
  let x = 3
  for (let i = 0; i < n; i++) out[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24
  return out
}

/** Streaming fflate zip: entries with data descriptors, like many zip tools produce. */
function streamedZip(files: Record<string, Uint8Array>, deflate: boolean) {
  const parts: Uint8Array[] = []
  const z = new Zip((err, chunk) => {
    if (err) throw err
    parts.push(chunk)
  })
  for (const [name, data] of Object.entries(files)) {
    const f = deflate ? new ZipDeflate(name, { level: 6 }) : new ZipPassThrough(name)
    z.add(f)
    f.push(data, true)
  }
  z.end()
  return new Blob(parts)
}

describe('zip-reader', () => {
  it('reads stored + deflated entries, UTF-8 names, folders', async () => {
    const img = noise(300_000)
    const zip = zipSync(
      {
        'Report/main.tex': strToU8('\\documentclass{article}\n'),
        'Report/figures/': new Uint8Array(0),
        'Report/figures/ä photo.png': [img, { level: 0 }],
        'Report/sections/intro.tex': strToU8('Intro '.repeat(1000)),
      },
      { level: 9 },
    )
    const blob = new Blob([zip])
    const entries = await readZipDirectory(blob)
    expect(entries.map(e => [e.path, e.isDirectory, e.method])).toEqual([
      ['Report/main.tex', false, 8],
      ['Report/figures/', true, 8],
      ['Report/figures/ä photo.png', false, 0],
      ['Report/sections/intro.tex', false, 8],
    ])
    const items = importableEntries(entries)
    expect(items.map(x => x.path)).toEqual(['figures/ä photo.png', 'main.tex', 'sections/intro.tex'])
    expect(await bytesOf(await readZipEntry(blob, items[0].entry))).toEqual(img)
    expect(new TextDecoder().decode(await bytesOf(await readZipEntry(blob, items[2].entry)))).toBe('Intro '.repeat(1000))
  })

  it('handles data-descriptor entries (streamed zips) and ignores junk', async () => {
    const blob = streamedZip(
      {
        'main.tex': strToU8('x'.repeat(5000)),
        '__MACOSX/._main.tex': strToU8('junk'),
        '.DS_Store': strToU8('junk'),
        'main.aux': strToU8('junk'),
        'img/a.png': noise(10_000),
      },
      true,
    )
    const items = importableEntries(await readZipDirectory(blob))
    expect(items.map(x => x.path)).toEqual(['img/a.png', 'main.tex'])
    expect((await readZipEntry(blob, items[1].entry)).size).toBe(5000)
    expect(await bytesOf(await readZipEntry(blob, items[0].entry))).toEqual(noise(10_000))
  })

  it('keeps paths when there is more than one top-level entry', async () => {
    const blob = new Blob([zipSync({ 'a/x.tex': strToU8('1'), 'b/y.tex': strToU8('2') })])
    expect(importableEntries(await readZipDirectory(blob)).map(x => x.path)).toEqual(['a/x.tex', 'b/y.tex'])
  })

  it('rejects non-zips and corrupt archives with ZipFormatError', async () => {
    await expect(readZipDirectory(new Blob([strToU8('definitely not a zip file at all')]))).rejects.toBeInstanceOf(ZipFormatError)
    const zip = zipSync({ 'a.tex': strToU8('hello'.repeat(100)) })
    const truncated = new Blob([zip.slice(0, 20), zip.slice(40)])
    await expect(readZipDirectory(truncated).then(es => readZipEntry(truncated, es[0]))).rejects.toBeInstanceOf(ZipFormatError)
  })

  it('ignore rules match the server', () => {
    expect(shouldIgnoreZipPath('x/.git/config')).toBe(true)
    expect(shouldIgnoreZipPath('.latexmkrc')).toBe(false)
    expect(shouldIgnoreZipPath('out/paper.synctex.gz')).toBe(true)
    expect(shouldIgnoreZipPath('paper.tex')).toBe(false)
    expect(zipSupportedInBrowser()).toBe(true)
  })
})
