// Large-project support: browser-side zip import (create → per-file upload → finish),
// streamed blob uploads, and streamed zip downloads.
import { env } from 'cloudflare:test'
import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { R2Keys } from '../../src/contracts'
import { gitBlobHash } from '../../src/lib/hash'
import { projectStore } from '../../src/api'
import { gitBlobHashOfBlob } from '../../src/api/ops'
import { MAX_UPLOAD_SIZE } from '../../src/api/names'
import { setup } from './helpers'

async function me(s: ReturnType<typeof setup>) {
  const u = await s.json('GET', '/user/personal_info')
  return { id: u.id, email: u.email, firstName: u.first_name, lastName: u.last_name }
}
const form = (name: string, bytes: Uint8Array | string, relativePath?: string) => {
  const fd = new FormData()
  fd.set('qqfile', new File([bytes], name))
  fd.set('name', name)
  if (relativePath) fd.set('relativePath', relativePath)
  return fd
}
/** Deterministic pseudo-random bytes (incompressible, like a photo). */
function noise(n: number, seed = 1) {
  const out = new Uint8Array(n)
  let x = seed
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0
    out[i] = x >>> 24
  }
  return out
}

describe('streamed blob hashing', () => {
  it('gitBlobHashOfBlob equals gitBlobHash (multi-chunk blob)', async () => {
    const bytes = noise(3 * 1024 * 1024 + 17)
    expect(await gitBlobHashOfBlob(new Blob([bytes]))).toBe(await gitBlobHash(bytes))
    expect(await gitBlobHashOfBlob(new Blob([]))).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
  })
})

describe('browser-side zip import', () => {
  it('create empty project, upload files with relativePath, finish picks the root doc', async () => {
    const s = setup()
    const created = await s.json('POST', '/project/new/import', { projectName: 'Final Report' })
    expect(created).toEqual({ success: true, project_id: expect.stringMatching(/^[0-9a-f]{24}$/) })
    const id = created.project_id as string
    expect((await s.json('GET', `/project/${id}/entities`)).entities).toEqual([])

    const img = noise(4 * 1024 * 1024)
    const uploads: Array<[string, Uint8Array | string, string]> = [
      ['main.tex', '\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n', 'main.tex'],
      ['intro.tex', 'Intro', 'sections/intro.tex'],
      ['old.tex', '\\documentclass{report}\n', 'archive/old/old.tex'],
      ['photo.jpg', img, 'figures/photos/photo.jpg'],
      ['refs.bib', '@a{b,}\n', 'refs.bib'],
    ]
    for (const [name, bytes, rel] of uploads) {
      const r = await s.req('POST', `/project/${id}/upload`, form(name, bytes, rel))
      expect(r.status, `${rel}: ${await r.clone().text()}`).toBe(200)
    }
    const fin = await s.json('POST', `/project/${id}/import/finish`)
    expect(fin).toEqual({ success: true, project_id: id, rootDocId: expect.any(String) })

    const ents = (await s.json('GET', `/project/${id}/entities`)).entities
    expect(ents).toEqual([
      { path: '/archive/old/old.tex', type: 'doc' },
      { path: '/figures/photos/photo.jpg', type: 'file' },
      { path: '/main.tex', type: 'doc' },
      { path: '/refs.bib', type: 'doc' },
      { path: '/sections/intro.tex', type: 'doc' },
    ])
    const join = (await projectStore(s.env).buildJoinProjectJson(id, await me(s)))!.project as any
    expect(join.name).toBe('Final Report')
    expect(join.rootDoc_id).toBe(fin.rootDocId)
    expect(join.rootFolder[0].docs.find((d: any) => d._id === join.rootDoc_id).name).toBe('main.tex')

    // the streamed binary upload landed in R2 intact, under its git blob hash
    const photo = join.rootFolder[0].folders.find((f: any) => f.name === 'figures').folders[0].fileRefs[0]
    expect(photo.hash).toBe(await gitBlobHash(img))
    const obj = await env.BLOBS.get(R2Keys.blob(photo.hash))
    expect(obj!.size).toBe(img.byteLength)
    expect(new Uint8Array(await obj!.arrayBuffer())).toEqual(img)
  })

  it('invalid project names fall back to Untitled; finish requires access', async () => {
    const s = setup()
    const { project_id } = await s.json('POST', '/project/new/import', { projectName: 'a/b' })
    const join = (await projectStore(s.env).buildJoinProjectJson(project_id, await me(s)))!.project as any
    expect(join.name).toBe('Untitled')
    expect(join.rootDoc_id).toBeFalsy()
    const fin = await s.json('POST', `/project/${project_id}/import/finish`)
    expect(fin.rootDocId).toBeNull()
    const missing = await s.req('POST', `/project/${'f'.repeat(24)}/import/finish`)
    expect(missing.status).toBeGreaterThanOrEqual(400)
  })

  it('per-file upload limit is enforced (file_too_large)', async () => {
    const s = setup()
    const { project_id: id } = await s.json('POST', '/project/new/import', { projectName: 'Big' })
    const r = await s.req('POST', `/project/${id}/upload`, form('huge.png', new Uint8Array(MAX_UPLOAD_SIZE + 1)))
    expect(r.status).toBe(422)
    expect(await r.json()).toEqual({ success: false, error: 'file_too_large' })
  })
})

describe('streamed zip download', () => {
  it('single project: docs, nested folders, large binary, empty folder', async () => {
    const s = setup()
    const { project_id: id } = await s.json('POST', '/project/new/import', { projectName: 'Stream Me' })
    const big = noise(6 * 1024 * 1024, 7)
    await s.req('POST', `/project/${id}/upload`, form('main.tex', '\\documentclass{article}\nX\n', 'main.tex'))
    await s.req('POST', `/project/${id}/upload`, form('big.png', big, 'img/big.png'))
    const tree = (await projectStore(s.env).buildJoinProjectJson(id, await me(s)))!.project as any
    await s.json('POST', `/project/${id}/folder`, { parent_folder_id: tree.rootFolder[0]._id, name: 'empty' })

    const res = await s.req('GET', `/project/${id}/download/zip`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/zip')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="Stream Me.zip"')
    expect(res.headers.get('content-length')).toBeNull() // streamed, not buffered
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()))
    expect(Object.keys(files).sort()).toEqual(['empty/', 'img/big.png', 'main.tex'])
    expect(strFromU8(files['main.tex'])).toBe('\\documentclass{article}\nX\n')
    expect(files['img/big.png']).toEqual(big)
  })

  it('multi-project download is a zip of project zips with de-duplicated names', async () => {
    const s = setup()
    const a = (await s.json('POST', '/project/new', { projectName: 'Same', template: 'example' })).project_id
    const b = (await s.json('POST', '/project/new', { projectName: 'Same' })).project_id
    const res = await s.req('GET', `/project/download/zip?project_ids=${a},${b}`)
    expect(res.status).toBe(200)
    const outer = unzipSync(new Uint8Array(await res.arrayBuffer()))
    expect(Object.keys(outer).sort()).toEqual(['Same (1).zip', 'Same.zip'])
    expect(Object.keys(unzipSync(outer['Same.zip'])).sort()).toEqual(['frog.jpg', 'main.tex', 'sample.bib'])
    expect(Object.keys(unzipSync(outer['Same (1).zip']))).toEqual(['main.tex'])
    expect(strFromU8(unzipSync(outer['Same (1).zip'])['main.tex'])).toContain('\\documentclass')
  })
})
