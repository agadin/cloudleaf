/**
 * End-to-end history tests: real Worker stack (dev Access auth → realtime → history → api), real ProjectDO,
 * D1 and R2. Edits go through a socket.io client (applyOtUpdate), file-tree changes through the api routes,
 * and history is read back with the vendored overleaf-editor-core exactly as the editor's ProjectSnapshot does.
 */
import { env } from 'cloudflare:test'
import { unzipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
import { R2Keys } from '../../src/contracts'
import { gitBlobHash } from '../../src/lib/hash'
import { CHUNK_SIZE } from '../../src/history/store'
import { Editor, docTexts, json, loadProjectSnapshot, me, newProject, req, tree, uploadForm } from './helpers'

const editors: Editor[] = []
afterEach(() => editors.splice(0).forEach(e => e.close()))
async function editor(projectId: string) {
  const e = await Editor.open(projectId)
  editors.push(e)
  return e
}

/** Assert the editor-side snapshot equals the live project (paths, doc texts, file hashes). */
async function expectSnapshotMatchesProject(projectId: string) {
  const { snapshot, version } = await loadProjectSnapshot(projectId)
  const live = await tree(projectId)
  const texts = await docTexts(projectId)
  const livePaths = [...live.byPath].filter(([, e]) => e.type !== 'folder').map(([p]) => p).sort()
  expect(snapshot.getFilePathnames().sort()).toEqual(livePaths)
  for (const [path, e] of live.byPath) {
    if (e.type === 'doc') expect(snapshot.getFile(path)!.getContent()).toBe(texts.get(path))
    if (e.type === 'file') {
      expect(snapshot.getFile(path)!.isEditable()).toBe(false)
      expect(snapshot.getFile(path)!.getHash()).toBe(e.hash)
    }
  }
  expect(version).toBe(await env.PROJECT_DO.getByName(projectId).historyVersion())
  return { snapshot, version }
}

const BOM_TEXT = '﻿\\section{BOM}\nsecond line'
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3, 255, 254])

/** A project with docs in folders, a BOM doc, a binary, edits, renames, moves and deletes. */
async function buildProject() {
  const p = await newProject()
  const ed = await editor(p.id)
  const folder = await json('POST', `/project/${p.id}/folder`, { parent_folder_id: p.rootId, name: 'chapters' })
  const intro = await json('POST', `/project/${p.id}/doc`, { parent_folder_id: folder._id, name: 'intro.tex' })
  const refs = await json('POST', `/project/${p.id}/doc`, { parent_folder_id: p.rootId, name: 'refs.bib' })
  const bom = await json('POST', `/project/${p.id}/upload?folder_id=${p.rootId}`, uploadForm('bom.tex', BOM_TEXT))
  const img = await json('POST', `/project/${p.id}/upload?folder_id=${p.rootId}`, uploadForm('frog.png', PNG))
  expect(bom.entity_type).toBe('doc')
  expect(img.entity_type).toBe('file')

  const mainText = await ed.join(p.mainId)
  await ed.apply(p.mainId, [{ p: 0, i: '% Hello 🐸 world\n' }])
  await ed.apply(p.mainId, [{ p: mainText.length + 17, i: '\nThe end.' }])
  await ed.apply(p.mainId, [{ p: 2, d: 'Hello' }, { p: 2, i: 'Bye' }])
  await ed.apply(intro._id, [{ p: 0, i: 'Intro text' }])
  await ed.apply(refs._id, [{ p: 0, i: '@book{x, title={T}}' }])
  expect(await ed.join(bom.entity_id)).toBe(BOM_TEXT)
  await ed.apply(bom.entity_id, [{ p: 1, i: '% after the BOM\n' }])

  await req('POST', `/project/${p.id}/doc/${refs._id}/rename`, { name: 'references.bib' })
  await req('POST', `/project/${p.id}/file/${img.entity_id}/move`, { folder_id: folder._id })
  await req('POST', `/project/${p.id}/folder/${folder._id}/rename`, { name: 'parts' })
  // edits after the folder rename must be recorded under the new pathname
  await ed.apply(intro._id, [{ p: 10, i: ' (renamed folder)' }])
  await ed.apply(refs._id, [{ p: 0, i: '% bib\n' }])
  return { ...p, ed, folderId: folder._id as string, introId: intro._id as string, refsId: refs._id as string, bomId: bom.entity_id as string, imgId: img.entity_id as string }
}

describe('project snapshot load (flush → latest/history → changes → blobs)', () => {
  it('replays with overleaf-editor-core to the current text of every doc, incl. BOM and astral chars', async () => {
    const p = await buildProject()
    const { snapshot } = await expectSnapshotMatchesProject(p.id)
    expect(snapshot.getFile('bom.tex')!.getContent()).toBe('﻿% after the BOM\n\\section{BOM}\nsecond line')
    expect(snapshot.getFile('parts/intro.tex')!.getContent()).toBe('Intro text (renamed folder)')
    expect(snapshot.getFile('parts/frog.png')!.getHash()).toBe(await gitBlobHash(PNG))

    // the BOM doc's original blob is served byte-exact (UTF-8 BOM bytes included)
    const bomHash = await gitBlobHash(BOM_TEXT)
    const res = await req('GET', `/project/${p.id}/blob/${bomHash}`)
    expect(res.status).toBe(200)
    const bytes = new Uint8Array(await res.arrayBuffer())
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(await gitBlobHash(bytes)).toBe(bomHash)

    // deleting docs and files is recorded too
    await req('DELETE', `/project/${p.id}/doc/${p.refsId}`)
    await req('DELETE', `/project/${p.id}/file/${p.imgId}`)
    await expectSnapshotMatchesProject(p.id)
    // deleting a folder removes every doc/file beneath it
    const nested = await json('POST', `/project/${p.id}/doc`, { parent_folder_id: p.folderId, name: 'nested.tex' })
    await json('POST', `/project/${p.id}/upload?folder_id=${p.folderId}`, uploadForm('pic.png', PNG))
    await p.ed.apply(nested._id, [{ p: 0, i: 'nested' }])
    await expectSnapshotMatchesProject(p.id)
    expect((await req('DELETE', `/project/${p.id}/folder/${p.folderId}`)).status).toBe(204)
    const after = await expectSnapshotMatchesProject(p.id)
    expect(after.snapshot.getFilePathnames().filter(x => x.startsWith('parts/'))).toEqual([])
  })

  it('serves raw history-v1 shapes and validates since', async () => {
    const p = await buildProject()
    const { chunk } = await json('GET', `/project/${p.id}/latest/history`)
    expect(chunk.startVersion).toBe(0)
    expect(chunk.history.snapshot).toEqual({ files: {} })
    const first = chunk.history.changes[0]
    expect(first).toMatchObject({ operations: [{ pathname: 'main.tex', file: { hash: expect.stringMatching(/^[0-9a-f]{40}$/), stringLength: expect.any(Number) } }], authors: [], v2Authors: [(await me()).id] })
    const n = chunk.history.changes.length
    expect(await json('GET', `/project/${p.id}/changes?since=${n}&paginated=true`)).toEqual({ changes: [], hasMore: false })
    const legacy = await json('GET', `/project/${p.id}/changes?since=${n - 2}`)
    expect(Array.isArray(legacy) && legacy.length).toBe(2)
    expect((await req('GET', `/project/${p.id}/changes?since=${n + 1}&paginated=true`)).status).toBe(400)
    // every blob the chunk references passes the /blob ACL
    for (const ch of chunk.history.changes) {
      for (const op of ch.operations) if (op.file) expect((await req('GET', `/project/${p.id}/blob/${op.file.hash}`)).status).toBe(200)
    }
    // a foreign project can't read them
    const other = await newProject('other')
    expect((await req('GET', `/project/${other.id}/blob/${first.operations[0].file.hash}`)).status).toBe(404)
  })

  it(`materialises a chunk snapshot every ${CHUNK_SIZE} changes`, async () => {
    const p = await newProject('long')
    const ed = await editor(p.id)
    const base = await env.PROJECT_DO.getByName(p.id).historyVersion()
    let text = await ed.join(p.mainId)
    for (let k = 0; base + k < CHUNK_SIZE + 5; k++) {
      const s = String(k % 10)
      await ed.apply(p.mainId, [{ p: text.length, i: s }])
      text += s
    }
    const { chunk } = await json('GET', `/project/${p.id}/latest/history`)
    expect(chunk.startVersion).toBe(CHUNK_SIZE)
    expect(chunk.history.changes).toHaveLength(5)
    expect(chunk.history.snapshot.files['main.tex']).toMatchObject({ hash: expect.any(String), stringLength: text.length - 5 })
    expect(await env.BLOBS.head(R2Keys.historySnapshot(p.id, CHUNK_SIZE))).not.toBeNull()
    const page = await json('GET', `/project/${p.id}/changes?since=0&paginated=true`)
    expect(page.changes).toHaveLength(1000)
    expect(page.hasMore).toBe(true)
    const { snapshot } = await expectSnapshotMatchesProject(p.id)
    expect(snapshot.getFile('main.tex')!.getContent()).toBe(text)
    // /updates pages back through the older chunk with the nextBeforeTimestamp (= version) quirk
    const u1 = await json('GET', `/project/${p.id}/updates?min_count=1`)
    expect(u1.updates).toHaveLength(1)
    expect(u1.nextBeforeTimestamp).toBe(CHUNK_SIZE)
    const u2 = await json('GET', `/project/${p.id}/updates?min_count=10&before=${u1.nextBeforeTimestamp}`)
    expect(u2.nextBeforeTimestamp).toBeUndefined()
    expect(u2.updates.at(-1).fromV).toBe(0)
  }, 120_000)
})

describe('History panel endpoints', () => {
  it('GET /updates summarises like project-history and injects users', async () => {
    const p = await buildProject()
    const user = await me()
    const { updates, nextBeforeTimestamp } = await json('GET', `/project/${p.id}/updates?min_count=10`)
    expect(nextBeforeTimestamp).toBeUndefined()
    const n = await env.PROJECT_DO.getByName(p.id).historyVersion()
    expect(updates[0].toV).toBe(n)
    expect(updates.at(-1).fromV).toBe(0)
    // consecutive and non-overlapping
    for (let i = 1; i < updates.length; i++) expect(updates[i].toV).toBe(updates[i - 1].fromV)
    for (const u of updates) {
      expect(u.meta.users).toEqual([{ id: user.id, first_name: user.first_name, last_name: user.last_name, email: user.email }])
      expect([...u.pathnames].sort()).toEqual(u.pathnames)
      // text ops and file ops are never mixed
      expect(u.pathnames.length > 0 && u.project_ops.length > 0).toBe(false)
    }
    // newest first: the last two edits (refs + intro after the renames)
    expect(updates[0].pathnames).toEqual(['parts/intro.tex', 'references.bib'])
    const ops = updates.flatMap((u: any) => u.project_ops)
    expect(ops).toContainEqual({ rename: { pathname: 'refs.bib', newPathname: 'references.bib' }, atV: expect.any(Number) })
    expect(ops).toContainEqual({ rename: { pathname: 'frog.png', newPathname: 'chapters/frog.png' }, atV: expect.any(Number) })
    expect(ops).toContainEqual({ rename: { pathname: 'chapters/intro.tex', newPathname: 'parts/intro.tex' }, atV: expect.any(Number) })
    expect(ops).toContainEqual({ add: { pathname: 'frog.png' }, atV: expect.any(Number) })

    // a label splits the summary at its version
    const label = await json('POST', `/project/${p.id}/labels`, { comment: 'checkpoint', version: n - 1 })
    const split = await json('GET', `/project/${p.id}/updates?min_count=10`)
    expect(split.updates[0]).toMatchObject({ fromV: n - 1, toV: n, labels: [] })
    expect(split.updates[1].toV).toBe(n - 1)
    expect(split.updates[1].labels).toEqual([{ id: label.id, comment: 'checkpoint', version: n - 1, user_id: user.id, created_at: label.created_at }])
  })

  it('GET /diff and /filetree/diff', async () => {
    const p = await newProject('diff')
    const ed = await editor(p.id)
    const v0 = await env.PROJECT_DO.getByName(p.id).historyVersion()
    const before = await ed.join(p.mainId)
    await ed.apply(p.mainId, [{ p: 0, i: 'AAA ' }])
    await ed.apply(p.mainId, [{ p: 4, d: before.slice(0, 5) }])
    const added = await json('POST', `/project/${p.id}/doc`, { parent_folder_id: p.rootId, name: 'new.tex' })
    await ed.apply(added._id, [{ p: 0, i: 'fresh' }])
    const img = await json('POST', `/project/${p.id}/upload?folder_id=${p.rootId}`, uploadForm('pic.png', PNG))
    const v1 = await env.PROJECT_DO.getByName(p.id).historyVersion()
    await req('DELETE', `/project/${p.id}/file/${img.entity_id}`)
    await req('POST', `/project/${p.id}/doc/${added._id}/rename`, { name: 'renamed.tex' })
    const v2 = await env.PROJECT_DO.getByName(p.id).historyVersion()

    const { diff } = await json('GET', `/project/${p.id}/diff?pathname=main.tex&from=${v0}&to=${v1}`)
    const user = await me()
    const after = (await docTexts(p.id)).get('main.tex')!
    expect(diff.map((d: any) => d.u ?? d.i ?? '').join('')).toBe(after)
    expect(diff.map((d: any) => d.u ?? d.d ?? '').join('')).toBe(before)
    expect(diff[0]).toEqual({ i: 'AAA ', meta: { users: [{ id: user.id, first_name: user.first_name, last_name: user.last_name, email: user.email }], start_ts: expect.any(Number), end_ts: expect.any(Number) } })
    expect(diff[1]).toMatchObject({ d: before.slice(0, 5) })

    expect(await json('GET', `/project/${p.id}/diff?pathname=pic.png&from=${v0}&to=${v2}`)).toEqual({ diff: { binary: true } })
    expect((await req('GET', `/project/${p.id}/diff?pathname=nope.tex&from=${v0}&to=${v2}`)).status).toBe(404)

    const ft = await json('GET', `/project/${p.id}/filetree/diff?from=${v0}&to=${v2}`)
    const byPath = Object.fromEntries(ft.diff.map((e: any) => [e.pathname, e]))
    expect(byPath['main.tex']).toEqual({ pathname: 'main.tex', operation: 'edited' })
    // added inside the window, then renamed: reported once, at its final pathname
    expect(byPath['renamed.tex']).toEqual({ pathname: 'renamed.tex', operation: 'added', editable: true })
    expect(byPath['new.tex']).toBeUndefined()
    expect(byPath['pic.png']).toEqual({ pathname: 'pic.png', operation: 'removed', deletedAtV: v1, editable: false })
  })

  it('labels CRUD', async () => {
    const p = await newProject('labels')
    const user = await me()
    const n = await env.PROJECT_DO.getByName(p.id).historyVersion()
    const label = await json('POST', `/project/${p.id}/labels`, { comment: 'v1', version: n })
    expect(label).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{24}$/),
      comment: 'v1',
      version: n,
      user_id: user.id,
      created_at: expect.any(String),
      user_display_name: `${user.first_name} ${user.last_name}`.trim() || user.email.split('@')[0],
    })
    expect(await json('GET', `/project/${p.id}/labels`)).toEqual([label])
    expect((await req('POST', `/project/${p.id}/labels`, { comment: 'x', version: n + 5 })).status).toBe(404)
    expect((await req('POST', `/project/${p.id}/labels`, { comment: 'x', version: '1' })).status).toBe(400)
    expect((await req('DELETE', `/project/${p.id}/labels/${label.id}`)).status).toBe(204)
    expect(await json('GET', `/project/${p.id}/labels`)).toEqual([])
  })
})

describe('restore / revert / download', () => {
  it('restore_file brings back a deleted doc and binary file (socket events + file-restore origin)', async () => {
    const p = await buildProject()
    const refsText = (await docTexts(p.id)).get('references.bib')!
    await req('DELETE', `/project/${p.id}/doc/${p.refsId}`)
    await req('DELETE', `/project/${p.id}/file/${p.imgId}`)
    const n = await env.PROJECT_DO.getByName(p.id).historyVersion()
    const ft = await json('GET', `/project/${p.id}/filetree/diff?from=${n - 2}&to=${n}`)
    const removed = Object.fromEntries(ft.diff.filter((e: any) => e.operation === 'removed').map((e: any) => [e.pathname, e.deletedAtV]))
    expect(removed).toEqual({ 'references.bib': n - 2, 'parts/frog.png': n - 1 })

    const doc = await json('POST', `/project/${p.id}/restore_file`, { version: removed['references.bib'], pathname: 'references.bib' })
    expect(doc).toEqual({ type: 'doc', id: expect.stringMatching(/^[0-9a-f]{24}$/) })
    expect((await docTexts(p.id)).get('references.bib')).toBe(refsText)
    const newDoc = await p.ed.client.waitFor(() => p.ed.client.events('reciveNewDoc').find(e => (e.args[1] as any)._id === doc.id))
    expect(newDoc.args.slice(0, 2)).toEqual([(await tree(p.id)).rootId, { _id: doc.id, name: 'references.bib' }])

    const file = await json('POST', `/project/${p.id}/restore_file`, { version: removed['parts/frog.png'], pathname: 'parts/frog.png' })
    expect(file.type).toBe('file')
    const live = await tree(p.id)
    expect(live.byPath.get('parts/frog.png')).toEqual({ id: file.id, type: 'file', hash: await gitBlobHash(PNG) })
    await p.ed.client.waitFor(() => p.ed.client.events('reciveNewFile').find(e => (e.args[1] as any)._id === file.id))

    // restoring onto an occupied name picks "<name> (Restored on <date>).<ext>"
    const again = await json('POST', `/project/${p.id}/restore_file`, { version: removed['references.bib'], pathname: 'references.bib' })
    const name = [...(await tree(p.id)).byPath].find(([, e]) => e.id === again.id)![0]
    expect(name).toMatch(/^references \(Restored on \d+(st|nd|rd|th) [A-Z][a-z]{2} \d{2} \d{1,2}:\d{2}:\d{2}\)\.bib$/)

    const { changes } = await json('GET', `/project/${p.id}/changes?since=${n}&paginated=true`)
    expect(changes[0].origin).toMatchObject({ kind: 'file-restore', path: 'references.bib', version: removed['references.bib'], timestamp: expect.any(String) })
    const { updates } = await json('GET', `/project/${p.id}/updates?min_count=1`)
    expect(updates[0].meta.origin.kind).toBe('file-restore')
    await expectSnapshotMatchesProject(p.id)
  })

  it('revert_file restores a doc to an older version in place (same id, OT broadcast)', async () => {
    const p = await newProject('revert')
    const ed = await editor(p.id)
    const original = await ed.join(p.mainId)
    const v = await env.PROJECT_DO.getByName(p.id).historyVersion()
    await ed.apply(p.mainId, [{ p: 0, i: 'garbage ' }])
    await ed.apply(p.mainId, [{ p: 0, d: 'garbage ' }, { p: 0, i: 'other ' }])
    const res = await json('POST', `/project/${p.id}/revert_file`, { version: v, pathname: 'main.tex' })
    expect(res).toEqual({ type: 'doc', id: p.mainId })
    expect((await docTexts(p.id)).get('main.tex')).toBe(original)
    const applied = await ed.client.waitFor(() => ed.client.events('otUpdateApplied').find(e => (e.args[0] as any).meta?.type === 'external'))
    expect((applied.args[0] as any).meta.origin).toMatchObject({ kind: 'file-restore', path: 'main.tex', version: v })
    const { updates } = await json('GET', `/project/${p.id}/updates?min_count=1`)
    expect(updates[0].meta.origin).toMatchObject({ kind: 'file-restore', path: 'main.tex' })
    expect(updates[0].pathnames).toEqual(['main.tex'])
    await expectSnapshotMatchesProject(p.id)
  })

  it('revert-project returns the tree to a version (adds back, deletes extras, restores contents)', async () => {
    const p = await buildProject()
    const v = await env.PROJECT_DO.getByName(p.id).historyVersion()
    const textsAtV = await docTexts(p.id)
    const pathsAtV = [...(await tree(p.id)).byPath].filter(([, e]) => e.type !== 'folder').map(([path]) => path).sort()
    // diverge: edit, delete, add, upload
    await p.ed.apply(p.mainId, [{ p: 0, i: 'later edit\n' }])
    await req('DELETE', `/project/${p.id}/doc/${p.bomId}`)
    await json('POST', `/project/${p.id}/doc`, { parent_folder_id: p.rootId, name: 'extra.tex' })
    await json('POST', `/project/${p.id}/upload?folder_id=${p.rootId}`, uploadForm('other.png', new Uint8Array([1, 2, 3, 0])))
    const res = await json('POST', `/project/${p.id}/revert-project`, { version: v })
    expect(res.map((r: any) => r.path).sort()).toEqual(pathsAtV)
    for (const r of res) expect(r).toEqual({ id: expect.stringMatching(/^[0-9a-f]{24}$/), type: expect.stringMatching(/^(doc|file)$/), path: expect.any(String) })
    expect(res.find((r: any) => r.path === 'main.tex').id).toBe(p.mainId) // kept in place
    const pathsNow = [...(await tree(p.id)).byPath].filter(([, e]) => e.type !== 'folder').map(([path]) => path).sort()
    expect(pathsNow).toEqual(pathsAtV)
    expect(await docTexts(p.id)).toEqual(textsAtV)
    const { updates } = await json('GET', `/project/${p.id}/updates?min_count=3`)
    expect(updates[0].meta.origin).toMatchObject({ kind: 'project-restore', version: v })
    await expectSnapshotMatchesProject(p.id)
  })

  it('GET /version/:v/zip downloads the project as it was', async () => {
    const p = await buildProject()
    const v = await env.PROJECT_DO.getByName(p.id).historyVersion()
    const texts = await docTexts(p.id)
    await p.ed.apply(p.mainId, [{ p: 0, i: 'after\n' }])
    const res = await req('GET', `/project/${p.id}/version/${v}/zip`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/zip')
    expect(res.headers.get('content-disposition')).toContain(`(Version ${v}).zip`)
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()))
    for (const [path, text] of texts) expect(new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(files[path]!)).toBe(text)
    expect([...files['parts/frog.png']!]).toEqual([...PNG])
    expect((await req('GET', `/project/${p.id}/version/${v + 100}/zip`)).status).toBe(404)
  })
})
