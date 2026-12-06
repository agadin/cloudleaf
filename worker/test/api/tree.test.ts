import { env } from 'cloudflare:test'
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate'
import { describe, expect, it } from 'vitest'
import { R2Keys } from '../../src/contracts'
import { signPath } from '../../src/lib/sign'
import { projectStore } from '../../src/api'
import { setup } from './helpers'

async function newProject(s: ReturnType<typeof setup>, name = 'P') {
  const { project_id } = await s.json('POST', '/project/new', { projectName: name })
  const join = await projectStore(s.env).buildJoinProjectJson(project_id, await me(s))
  const rootId = (join!.project as any).rootFolder[0]._id as string
  s.dos.reset()
  return { id: project_id as string, rootId }
}
async function me(s: ReturnType<typeof setup>) {
  const u = await s.json('GET', '/user/personal_info')
  return { id: u.id, email: u.email, firstName: u.first_name, lastName: u.last_name }
}
const txt = async (r: Response) => new TextDecoder().decode(await r.arrayBuffer())
const upload = (name: string, bytes: Uint8Array | string, extra: Record<string, string> = {}) => {
  const fd = new FormData()
  fd.set('qqfile', new File([bytes], name))
  fd.set('name', name)
  for (const [k, v] of Object.entries(extra)) fd.set(k, v)
  return fd
}

describe('file tree: create/rename/move/delete emit exact events', () => {
  it('doc + folder create', async () => {
    const s = setup()
    const { id, rootId } = await newProject(s)
    const uid = (await me(s)).id
    const folder = await s.json('POST', `/project/${id}/folder`, { parent_folder_id: rootId, name: 'chapters' })
    expect(folder).toEqual({ _id: expect.stringMatching(/^[0-9a-f]{24}$/), name: 'chapters', docs: [], fileRefs: [], folders: [] })
    const doc = await s.json('POST', `/project/${id}/doc`, { parent_folder_id: folder._id, name: 'intro.tex' })
    expect(doc).toEqual({ _id: expect.any(String), name: 'intro.tex' })
    expect(s.dos.calls.find(c => c.method === 'createDoc')!.args).toEqual([doc._id, [''], uid])
    expect(s.dos.emits(id)).toEqual([
      ['reciveNewFolder', rootId, folder, uid],
      ['reciveNewDoc', folder._id, { _id: doc._id, name: 'intro.tex' }, 'editor', uid],
    ])
    // duplicates and bad names
    expect((await s.req('POST', `/project/${id}/doc`, { parent_folder_id: folder._id, name: 'intro.tex' })).status).toBe(400)
    expect((await s.req('POST', `/project/${id}/doc`, { parent_folder_id: rootId, name: 'a/b.tex' })).status).toBe(400)
    expect((await s.req('POST', `/project/${id}/doc`, { parent_folder_id: rootId, name: '' })).status).toBe(400)
  })

  it('rename, move, delete', async () => {
    const s = setup()
    const { id, rootId } = await newProject(s)
    const f = await s.json('POST', `/project/${id}/folder`, { parent_folder_id: rootId, name: 'f' })
    const d = await s.json('POST', `/project/${id}/doc`, { parent_folder_id: rootId, name: 'a.tex' })
    s.dos.reset()
    expect((await s.req('POST', `/project/${id}/doc/${d._id}/rename`, { name: 'b.tex' })).status).toBe(204)
    expect((await s.req('POST', `/project/${id}/doc/${d._id}/move`, { folder_id: f._id })).status).toBe(204)
    expect((await s.req('POST', `/project/${id}/folder/${f._id}/move`, { folder_id: f._id })).status).toBe(400) // into itself
    expect((await s.req('DELETE', `/project/${id}/folder/${f._id}`)).status).toBe(204)
    expect(s.dos.emits(id)).toEqual([
      ['reciveEntityRename', d._id, 'b.tex'],
      ['reciveEntityMove', d._id, f._id],
      ['removeEntity', f._id, 'editor'],
    ])
    expect(s.dos.calls.filter(c => c.method === 'deleteDoc').map(c => c.args[0])).toEqual([d._id])
    const ents = await s.json('GET', `/project/${id}/entities`)
    expect(ents.entities.map((e: any) => e.path)).toEqual(['/main.tex'])
  })

  it('deleting the root doc clears rootDoc_id', async () => {
    const s = setup()
    const { id } = await newProject(s)
    const join = (await projectStore(s.env).buildJoinProjectJson(id, await me(s)))!.project as any
    const mainId = join.rootDoc_id
    expect(mainId).toMatch(/^[0-9a-f]{24}$/)
    await s.req('DELETE', `/project/${id}/doc/${mainId}`)
    const after = (await projectStore(s.env).buildJoinProjectJson(id, await me(s)))!.project as any
    expect(after.rootDoc_id).toBeUndefined()
  })
})

describe('upload', () => {
  it('binary upload: git blob sha1 matches `git hash-object`, stored in R2, reciveNewFile emitted', async () => {
    const s = setup()
    const { id, rootId } = await newProject(s)
    const uid = (await me(s)).id
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, ...new TextEncoder().encode('binary')])
    const res = await s.req('POST', `/project/${id}/upload?folder_id=${rootId}`, upload('pic.png', bytes))
    const body = (await res.json()) as any
    expect(body).toEqual({ success: true, entity_id: expect.any(String), entity_type: 'file', hash: '50fba21381a3e7cbed46a8f6faf6f43f51639012' })
    const obj = await env.BLOBS.get(R2Keys.blob(body.hash))
    expect(new Uint8Array(await obj!.arrayBuffer())).toEqual(bytes)
    const [ev] = s.dos.emits(id)
    expect(ev[0]).toBe('reciveNewFile')
    expect(ev[1]).toBe(rootId)
    expect(ev[2]).toMatchObject({ _id: body.entity_id, name: 'pic.png', hash: body.hash, created: expect.any(String) })
    expect(ev.slice(3)).toEqual(['upload', null, uid])
  })

  it('text upload becomes a doc (CRLF split); text extension with NUL bytes becomes a file; re-upload replaces content', async () => {
    const s = setup()
    const { id, rootId } = await newProject(s)
    const r1 = (await (await s.req('POST', `/project/${id}/upload?folder_id=${rootId}`, upload('refs.bib', '@a{x,\r\n}\r\n'))).json()) as any
    expect(r1).toMatchObject({ success: true, entity_type: 'doc' })
    expect(s.dos.calls.find(c => c.method === 'createDoc')!.args[1]).toEqual(['@a{x,', '}', ''])
    expect(s.dos.emits(id)[0].slice(0, 2)).toEqual(['reciveNewDoc', rootId])
    const r2 = (await (await s.req('POST', `/project/${id}/upload?folder_id=${rootId}`, upload('weird.tex', 'a\u0000b'))).json()) as any
    expect(r2.entity_type).toBe('file')
    s.dos.reset()
    const r3 = (await (await s.req('POST', `/project/${id}/upload?folder_id=${rootId}`, upload('refs.bib', 'new'))).json()) as any
    expect(r3).toMatchObject({ entity_type: 'doc', entity_id: r1.entity_id })
    expect(s.dos.calls.find(c => c.method === 'setDocLines')!.args.slice(0, 2)).toEqual([r1.entity_id, ['new']])
  })

  it('docs above 6 MB are stored as binary files', async () => {
    const s = setup()
    const { id, rootId } = await newProject(s)
    const big = new Uint8Array(6 * 1024 * 1024 + 1).fill(0x61)
    const r = (await (await s.req('POST', `/project/${id}/upload?folder_id=${rootId}`, upload('big.tex', big))).json()) as any
    expect(r.entity_type).toBe('file')
  })

  it('relativePath creates folders (mkdirp) and invalid names are 422', async () => {
    const s = setup()
    const { id, rootId } = await newProject(s)
    const r = (await (await s.req('POST', `/project/${id}/upload?folder_id=${rootId}`, upload('x.tex', 'hi', { relativePath: 'sub/dir/x.tex' }))).json()) as any
    expect(r.success).toBe(true)
    expect(s.dos.emits(id).map(e => e[0])).toEqual(['reciveNewFolder', 'reciveNewFolder', 'reciveNewDoc'])
    const ents = await s.json('GET', `/project/${id}/entities`)
    expect(ents.entities.map((e: any) => e.path)).toContain('/sub/dir/x.tex')
    const bad = await s.req('POST', `/project/${id}/upload?folder_id=${rootId}`, upload('a*b.tex', 'x'))
    expect(bad.status).toBe(422)
    expect(await bad.json()).toEqual({ success: false, error: 'invalid_filename' })
    const nullPath = (await (await s.req('POST', `/project/${id}/upload?folder_id=${rootId}`, upload('y.tex', 'y', { relativePath: 'null' }))).json()) as any
    expect(nullPath.success).toBe(true)
  })
})

describe('blobs', () => {
  async function withBlob() {
    const s = setup()
    const { id, rootId } = await newProject(s)
    const r = (await (await s.req('POST', `/project/${id}/upload?folder_id=${rootId}`, upload('hello.txt.png', 'hello world\n'))).json()) as any
    return { s, id, hash: r.hash as string, fileId: r.entity_id as string }
  }

  it('GET full, HEAD, ETag/304', async () => {
    const { s, id, hash } = await withBlob()
    expect(hash).toBe('3b18e512dba79e4c8300dd08aeb37f8e728b8dad')
    const full = await s.req('GET', `/project/${id}/blob/${hash}`)
    expect(full.status).toBe(200)
    expect(full.headers.get('content-type')).toBe('application/octet-stream')
    expect(full.headers.get('etag')).toBe(hash)
    expect(full.headers.get('content-length')).toBe('12')
    expect(await txt(full)).toBe('hello world\n')
    const head = await s.req('HEAD', `/project/${id}/blob/${hash}`)
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe('12')
    const nm = await s.req('GET', `/project/${id}/blob/${hash}`, undefined, { 'If-None-Match': hash })
    expect(nm.status).toBe(304)
  })

  it('Range requests → 206 with Content-Range; suffix and open ranges; 416 when out of bounds', async () => {
    const { s, id, hash } = await withBlob()
    const r = await s.req('GET', `/project/${id}/blob/${hash}`, undefined, { Range: 'bytes=0-4' })
    expect(r.status).toBe(206)
    expect(r.headers.get('content-range')).toBe('bytes 0-4/12')
    expect(r.headers.get('content-length')).toBe('5')
    expect(await txt(r)).toBe('hello')
    const open = await s.req('GET', `/project/${id}/blob/${hash}`, undefined, { Range: 'bytes=6-' })
    expect(await txt(open)).toBe('world\n')
    expect(open.headers.get('content-range')).toBe('bytes 6-11/12')
    const suffix = await s.req('GET', `/project/${id}/blob/${hash}`, undefined, { Range: 'bytes=-6' })
    expect(await txt(suffix)).toBe('world\n')
    const big = await s.req('GET', `/project/${id}/blob/${hash}`, undefined, { Range: 'bytes=0-1000' })
    expect(big.headers.get('content-range')).toBe('bytes 0-11/12')
    const oob = await s.req('GET', `/project/${id}/blob/${hash}`, undefined, { Range: 'bytes=50-60' })
    expect(oob.status).toBe(416)
  })

  it('404 for blobs not referenced by the project; /file/:id download; signed /internal/blob', async () => {
    const { s, id, hash, fileId } = await withBlob()
    const other = await newProject(s, 'Other')
    expect((await s.req('GET', `/project/${other.id}/blob/${hash}`)).status).toBe(404)
    expect((await s.req('GET', `/project/${id}/blob/${'0'.repeat(40)}`)).status).toBe(404)
    const f = await s.req('GET', `/Project/${id}/file/${fileId}`)
    expect(f.status).toBe(200)
    expect(f.headers.get('content-disposition')).toContain('attachment')
    const signed = await signPath(s.env.SIGNING_KEY, `/internal/blob/${hash}`)
    const ok = await s.req('GET', signed)
    expect(ok.status).toBe(200)
    expect(await txt(ok)).toBe('hello world\n')
    const tampered = signed.slice(0, -1) + (signed.endsWith('0') ? '1' : '0')
    expect((await s.req('GET', tampered)).status).toBe(403)
  })
})

describe('zip', () => {
  it('download zip contains docs from ProjectDO and files from R2', async () => {
    const s = setup()
    const { project_id: id } = await s.json('POST', '/project/new', { projectName: 'Zip Me', template: 'example' })
    const res = await s.req('GET', `/project/${id}/download/zip`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="Zip Me.zip"')
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()))
    expect(Object.keys(files).sort()).toEqual(['frog.jpg', 'main.tex', 'sample.bib'])
    expect(strFromU8(files['main.tex'])).toContain('\\documentclass')
    expect(files['frog.jpg'].byteLength).toBe(97080)
  })

  it('project upload from zip strips a single top folder and picks the root doc', async () => {
    const s = setup()
    const zip = zipSync({
      'paper/main.tex': strToU8('\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n'),
      'paper/sec/a.tex': strToU8('A'),
      'paper/img.png': new Uint8Array([0x89, 0x50, 0x00, 0x01]),
      'paper/main.aux': strToU8('ignored'),
      'paper/__MACOSX/junk': strToU8('ignored'),
    })
    const fd = new FormData()
    fd.set('qqfile', new File([zip], 'paper.zip'))
    fd.set('name', 'paper.zip')
    const r = (await (await s.req('POST', '/project/new/upload', fd)).json()) as any
    expect(r).toEqual({ success: true, project_id: expect.any(String) })
    const ents = await s.json('GET', `/project/${r.project_id}/entities`)
    expect(ents.entities).toEqual([
      { path: '/img.png', type: 'file' },
      { path: '/main.tex', type: 'doc' },
      { path: '/sec/a.tex', type: 'doc' },
    ])
    const join = (await projectStore(s.env).buildJoinProjectJson(r.project_id, await me(s)))!.project as any
    expect(join.name).toBe('paper')
    expect(join.rootFolder[0].docs.find((d: any) => d._id === join.rootDoc_id).name).toBe('main.tex')
    const main = s.dos.docs.get(r.project_id)!.get(join.rootDoc_id)!
    expect(main.lines.join('\n')).toBe('\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')
  })
})
