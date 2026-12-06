/** Folder-sync API (worker/src/sync) through the real stack: Access dev auth → sync → api, real ProjectDO. */
import { env, runDurableObjectAlarm, SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { gitBlobHash } from '../../src/lib/hash'
import { newObjectId } from '../../src/lib/ids'
import { BASE, Editor, json, me, newProject, req, tree } from '../history/helpers'

const S = '/api/cloudleaf/sync'

async function manifest(projectId: string) {
  return json<{ cursor: string; rootFolderId: string; canWrite: boolean; entries: Array<{ id: string; type: string; path: string; hash?: string; version?: number; size?: number }> }>(
    'GET', `${S}/project/${projectId}/manifest`)
}
const entry = async (projectId: string, path: string) => (await manifest(projectId)).entries.find(e => e.path === path)
async function listed(projectId: string) {
  const { projects } = await json<{ projects: Array<{ id: string; cursor: string; name: string; canWrite: boolean; trashed: boolean }> }>('GET', `${S}/projects`)
  return projects.find(p => p.id === projectId)
}
function upload(projectId: string, path: string, body: Uint8Array | string, baseHash?: string) {
  const q = new URLSearchParams({ path })
  if (baseHash) q.set('baseHash', baseHash)
  return rawPost(`${S}/project/${projectId}/upload?${q}`, body)
}
let csrf: string | null = null
async function rawPost(path: string, body: Uint8Array | string, method = 'POST') {
  if (!csrf) csrf = (await json<{ csrfToken: string }>('GET', `${S}/session`)).csrfToken
  return SELF.fetch(`${BASE}${path}`, { method, headers: { 'X-Csrf-Token': csrf, 'Content-Type': 'application/octet-stream' }, body })
}
const putDoc = (projectId: string, docId: string, text: string, baseHash: string) =>
  rawPost(`${S}/project/${projectId}/doc/${docId}?baseHash=${baseHash}`, text, 'PUT')

describe('session + projects', () => {
  it('returns the user and a working CSRF token', async () => {
    const s = await json<{ apiVersion: number; user: { email: string }; csrfToken: string }>('GET', `${S}/session`)
    expect(s.apiVersion).toBe(1)
    expect(s.user.email).toBe('dev@example.com')
    const p = await newProject('Session check')
    const res = await SELF.fetch(`${BASE}${S}/project/${p.id}/folder`, {
      method: 'POST', headers: { 'X-Csrf-Token': s.csrfToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'a' }),
    })
    expect(res.status).toBe(200)
    const bad = await SELF.fetch(`${BASE}${S}/project/${p.id}/folder`, { method: 'POST', body: JSON.stringify({ path: 'b' }), headers: { 'Content-Type': 'application/json' } })
    expect(bad.status).toBe(403)
  })

  it('lists projects with a cursor that moves on tree changes and on doc edits (after the DO flush)', async () => {
    const p = await newProject('Cursor project')
    const before = await listed(p.id)
    expect(before).toMatchObject({ name: 'Cursor project', canWrite: true, trashed: false })
    await json('POST', `${S}/project/${p.id}/folder`, { path: 'figs' })
    const afterTree = await listed(p.id)
    expect(afterTree!.cursor).not.toBe(before!.cursor)

    // doc edit through an editor socket → ProjectDO alarm flush bumps sync_doc_cursor
    const ed = await Editor.open(p.id)
    await ed.join(p.mainId)
    await ed.apply(p.mainId, [{ p: 0, i: '% edited\n' }])
    ed.close()
    // (a leading-edge bump fired when main.tex was created, so this edit falls in the 5 s throttle window;)
    // the trailing bump from the alarm flush always follows
    await runDurableObjectAlarm(env.PROJECT_DO.getByName(p.id))
    expect((await listed(p.id))!.cursor).not.toBe(afterTree!.cursor)
  })
})

describe('manifest + content', () => {
  it('lists every entity with git blob hashes and doc versions', async () => {
    const p = await newProject('Manifest project')
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 255])
    expect((await upload(p.id, 'figs/a.png', png)).status).toBe(200)
    expect((await upload(p.id, 'chapters/intro.tex', 'Hello\r\nworld\n')).status).toBe(200)
    const m = await manifest(p.id)
    const byPath = new Map(m.entries.map(e => [e.path, e]))
    expect([...byPath.keys()]).toEqual(['chapters', 'chapters/intro.tex', 'figs', 'figs/a.png', 'main.tex'])
    expect(byPath.get('figs')!.type).toBe('folder')
    expect(byPath.get('figs/a.png')).toMatchObject({ type: 'file', hash: await gitBlobHash(png), size: png.byteLength })
    const intro = byPath.get('chapters/intro.tex')!
    expect(intro).toMatchObject({ type: 'doc', hash: await gitBlobHash('Hello\nworld\n'), version: 0 })

    const docRes = await req('GET', `${S}/project/${p.id}/doc/${intro.id}`)
    expect(await docRes.text()).toBe('Hello\nworld\n')
    expect(docRes.headers.get('x-cloudleaf-hash')).toBe(intro.hash)
    const fileRes = await req('GET', `${S}/project/${p.id}/file/${byPath.get('figs/a.png')!.id}`)
    expect(new Uint8Array(await fileRes.arrayBuffer())).toEqual(png)
  })
})

describe('doc updates', () => {
  it('applies with the right base, live to open editors; 409 with a stale base', async () => {
    const p = await newProject('Doc update project')
    const main = (await entry(p.id, 'main.tex'))!
    const ed = await Editor.open(p.id)
    await ed.join(p.mainId)

    const res = await putDoc(p.id, p.mainId, 'From disk\n', main.hash!)
    expect(res.status).toBe(200)
    const body = await res.json<{ hash: string; version: number }>()
    expect(body.hash).toBe(await gitBlobHash('From disk\n'))
    expect(body.version).toBeGreaterThan(main.version!)
    // the open editor received an external OT update
    const applied = await ed.client.waitFor(() => ed.client.events('otUpdateApplied').find(e => (e.args[0] as any).meta?.source === 'folder-sync'))
    expect((applied.args[0] as any).doc).toBe(p.mainId)
    ed.close()

    // stale base → 409, nothing changed
    const stale = await putDoc(p.id, p.mainId, 'Overwrite\n', main.hash!)
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ error: 'conflict', reason: 'stale', hash: body.hash })
    expect((await entry(p.id, 'main.tex'))!.hash).toBe(body.hash)

    // same text with the current base → no-op success
    const same = await putDoc(p.id, p.mainId, 'From disk\n', body.hash)
    expect(same.status).toBe(200)
    expect((await same.json<{ version: number }>()).version).toBe(body.version)
  })

  it('upload replaces an existing doc only with a matching baseHash', async () => {
    const p = await newProject('Upload replace project')
    const main = (await entry(p.id, 'main.tex'))!
    expect((await upload(p.id, 'main.tex', 'x')).status).toBe(409) // exists, no base
    expect((await upload(p.id, 'main.tex', 'x', 'f'.repeat(40))).status).toBe(409) // stale base
    const ok = await upload(p.id, 'main.tex', 'replaced\n', main.hash)
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ id: main.id, type: 'doc', hash: await gitBlobHash('replaced\n') })
    expect((await upload(p.id, 'gone.tex', 'x', main.hash)).status).toBe(409) // base for something that no longer exists
  })

  it('binary files: create, replace with base, reject stale', async () => {
    const p = await newProject('Binary project')
    const v1 = new Uint8Array([0, 1, 2, 3])
    const r1 = await (await upload(p.id, 'img/x.bin', v1)).json<{ id: string; type: string; hash: string }>()
    expect(r1.type).toBe('file')
    const v2 = new Uint8Array([9, 9, 9])
    expect((await upload(p.id, 'img/x.bin', v2, await gitBlobHash(v2))).status).toBe(409)
    const r2 = await upload(p.id, 'img/x.bin', v2, r1.hash)
    expect(r2.status).toBe(200)
    expect((await entry(p.id, 'img/x.bin'))!.hash).toBe(await gitBlobHash(v2))
  })
})

describe('tree operations', () => {
  it('moves/renames, deletes with base checks, refuses non-empty folder deletes', async () => {
    const p = await newProject('Tree ops project')
    const a = await (await upload(p.id, 'sec/a.tex', 'A\n')).json<{ id: string; hash: string }>()
    // rename + move into a new folder
    expect((await req('POST', `${S}/project/${p.id}/move`, { id: a.id, path: 'parts/b.tex' })).status).toBe(200)
    expect((await entry(p.id, 'parts/b.tex'))!.id).toBe(a.id)
    // target exists → 409
    expect((await req('POST', `${S}/project/${p.id}/move`, { id: a.id, path: 'main.tex' })).status).toBe(409)
    // folder rename
    const sec = (await entry(p.id, 'parts'))!
    expect((await req('POST', `${S}/project/${p.id}/move`, { id: sec.id, path: 'chapters' })).status).toBe(200)
    expect((await entry(p.id, 'chapters/b.tex'))!.id).toBe(a.id)

    // delete with stale base → 409; non-empty folder → 409
    expect((await req('POST', `${S}/project/${p.id}/delete`, { id: a.id, baseHash: 'f'.repeat(40) })).status).toBe(409)
    expect((await req('POST', `${S}/project/${p.id}/delete`, { id: sec.id })).status).toBe(409)
    expect((await req('POST', `${S}/project/${p.id}/delete`, { id: a.id, baseHash: a.hash })).status).toBe(200)
    expect((await req('POST', `${S}/project/${p.id}/delete`, { id: sec.id })).status).toBe(200)
    const paths = (await manifest(p.id)).entries.map(e => e.path)
    expect(paths).toEqual(['main.tex', 'sec']) // 'sec' was emptied by the first move, never deleted
    // deleting something already gone is idempotent
    expect(await json('POST', `${S}/project/${p.id}/delete`, { id: a.id })).toMatchObject({ already: true })
  })

  it('rejects unsafe paths', async () => {
    const p = await newProject('Path project')
    for (const path of ['../x.tex', 'a/../../b.tex', 'a\\b.tex', '']) {
      const res = await upload(p.id, path, 'x')
      expect(res.status, path).toBe(400)
    }
  })
})

describe('permissions', () => {
  async function foreignProject(memberPrivilege?: 'readOnly' | 'readAndWrite') {
    const owner = newObjectId()
    const pid = newObjectId()
    const root = newObjectId()
    const now = Date.now()
    await env.DB.batch([
      env.DB.prepare('INSERT INTO users (id, email, sign_up_date) VALUES (?, ?, ?)').bind(owner, `${owner}@example.com`, now),
      env.DB.prepare('INSERT INTO projects (id, name, owner_id, created, last_updated) VALUES (?, ?, ?, ?, ?)').bind(pid, 'Foreign', owner, now, now),
      env.DB.prepare("INSERT INTO entities (id, project_id, type, name, parent_id, created) VALUES (?, ?, 'folder', 'rootFolder', NULL, ?)").bind(root, pid, now),
    ])
    if (memberPrivilege) {
      const u = await me()
      await env.DB.prepare('INSERT INTO project_members (project_id, user_id, privilege, pending, created) VALUES (?, ?, ?, 0, ?)').bind(pid, u.id, memberPrivilege, Date.now()).run()
    }
    return pid
  }

  it("hides other users' projects (404 everywhere, absent from the list)", async () => {
    const pid = await foreignProject()
    expect(await listed(pid)).toBeUndefined()
    expect((await req('GET', `${S}/project/${pid}/manifest`)).status).toBe(404)
    expect((await upload(pid, 'x.tex', 'x')).status).toBe(404)
    expect((await req('POST', `${S}/project/${pid}/folder`, { path: 'a' })).status).toBe(404)
  })

  it('read-only members can read but not write', async () => {
    const pid = await foreignProject('readOnly')
    expect(await listed(pid)).toMatchObject({ canWrite: false })
    const m = await manifest(pid)
    expect(m.canWrite).toBe(false)
    expect((await upload(pid, 'x.tex', 'x')).status).toBe(403)
    expect((await req('POST', `${S}/project/${pid}/folder`, { path: 'a' })).status).toBe(403)
    expect((await req('POST', `${S}/project/${pid}/delete`, { id: m.rootFolderId })).status).toBe(403)
  })

  it('read-write members can write', async () => {
    const pid = await foreignProject('readAndWrite')
    expect((await upload(pid, 'x.tex', 'x\n')).status).toBe(200)
    const t = await tree(pid)
    expect(t.byPath.get('x.tex')?.type).toBe('doc')
  })
})

describe('peer sync helpers', () => {
  it('creates an empty project with a caller-chosen id; 409 when the id exists', async () => {
    const id = newObjectId()
    expect(await json('POST', `${S}/projects`, { id, name: 'Peer project', compiler: 'xelatex' })).toEqual({ id, name: 'Peer project' })
    const m = await manifest(id)
    expect(m.entries).toEqual([])
    expect(m).toMatchObject({ compiler: 'xelatex', rootDocPath: null })
    expect((await req('POST', `${S}/projects`, { id, name: 'again' })).status).toBe(409)
    expect((await req('POST', `${S}/projects`, { id: 'nope', name: 'x' })).status).toBe(400)
  })

  it('sets name, compiler and root doc by path', async () => {
    const p = await newProject('Meta project')
    await upload(p.id, 'thesis.tex', '\\documentclass{article}\n')
    expect((await req('POST', `${S}/project/${p.id}/settings`, { name: 'Renamed', compiler: 'lualatex', rootDocPath: 'thesis.tex' })).status).toBe(200)
    const m = await manifest(p.id)
    expect(m).toMatchObject({ compiler: 'lualatex', rootDocPath: 'thesis.tex' })
    expect((await listed(p.id))!.name).toBe('Renamed')
    expect((await req('POST', `${S}/project/${p.id}/settings`, { rootDocPath: 'missing.tex' })).status).toBe(409)
    expect((await req('POST', `${S}/project/${p.id}/settings`, { compiler: 'troff' })).status).toBe(400)
  })

  it('creates files by hash from blobs the user already has, 412 otherwise', async () => {
    const p = await newProject('Hash source')
    const q = await newProject('Hash target')
    const bytes = new Uint8Array([7, 7, 7, 0, 1])
    const hash = await gitBlobHash(bytes)
    const viaHash = (pid: string, h: string) => rawPost(`${S}/project/${pid}/upload?path=img/k.bin&hash=${h}`, new Uint8Array())
    expect((await viaHash(q.id, hash)).status).toBe(412)
    await upload(p.id, 'k.bin', bytes)
    const res = await viaHash(q.id, hash)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ type: 'file', hash })
    // text names never go by hash (they must be classified from their bytes)
    await upload(p.id, 'notes.txt', 'hello\n')
    expect((await rawPost(`${S}/project/${q.id}/upload?path=notes.txt&hash=${await gitBlobHash('hello\n')}`, new Uint8Array())).status).toBe(412)
    const got = await req('GET', `${S}/project/${q.id}/file/${(await entry(q.id, 'img/k.bin'))!.id}`)
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes)
  })
})
