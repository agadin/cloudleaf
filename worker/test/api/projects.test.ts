import { describe, expect, it } from 'vitest'
import { setup } from './helpers'

describe('projects: CRUD + dashboard', () => {
  it('creates a basic project with main.tex as root doc and lists it', async () => {
    const s = setup()
    const created = await s.json('POST', '/project/new', { projectName: 'My Paper', template: 'none' })
    expect(created.project_id).toMatch(/^[0-9a-f]{24}$/)
    expect(created.owner.email).toBe('dev@example.com')
    const createDoc = s.dos.calls.find(c => c.method === 'createDoc' && c.projectId === created.project_id)!
    const lines = createDoc.args[1] as string[]
    expect(lines[0]).toBe('\\documentclass{article}')
    expect(lines).toContain('\\title{My Paper}')
    expect(s.dos.emits(created.project_id)).toEqual([]) // no broadcasts while building a new project

    const list = await s.json('POST', '/api/project', { sort: { by: 'lastUpdated', order: 'desc' } })
    const p = list.projects.find((x: any) => x.id === created.project_id)
    expect(p).toMatchObject({ name: 'My Paper', archived: false, trashed: false, accessLevel: 'owner', source: 'owner' })
    expect(p.owner).toMatchObject({ email: 'dev@example.com' })
    expect(p.lastUpdatedBy).toMatchObject({ email: 'dev@example.com' })
    expect(typeof p.lastUpdated).toBe('string')
  })

  it('example project has main.tex, sample.bib and frog.jpg (blob in R2)', async () => {
    const s = setup()
    const { project_id } = await s.json('POST', '/project/new', { projectName: 'Example', template: 'example' })
    const ents = await s.json('GET', `/project/${project_id}/entities`)
    expect(ents.entities).toEqual([
      { path: '/frog.jpg', type: 'file' },
      { path: '/main.tex', type: 'doc' },
      { path: '/sample.bib', type: 'doc' },
    ])
  })

  it('rename, trash/untrash, archive, delete', async () => {
    const s = setup()
    const { project_id: id } = await s.json('POST', '/project/new', { projectName: 'A' })
    expect((await s.req('POST', `/project/${id}/rename`, { newProjectName: 'B' })).status).toBe(200)
    expect(s.dos.emits(id)).toContainEqual(['projectNameUpdated', 'B'])
    expect((await s.req('POST', `/project/${id}/rename`, { newProjectName: '' })).status).toBe(400)

    const find = async () => (await s.json('POST', '/api/project', {})).projects.find((x: any) => x.id === id)
    expect((await find()).name).toBe('B')
    await s.req('POST', `/project/${id}/trash`)
    expect(await find()).toMatchObject({ trashed: true, archived: false })
    expect((await s.json('POST', '/api/project', { filters: { trashed: true } })).projects.map((p: any) => p.id)).toContain(id)
    await s.req('DELETE', `/project/${id}/trash`)
    expect(await find()).toMatchObject({ trashed: false })
    await s.req('POST', `/Project/${id}/archive`) // capitalised path goes through the normaliser
    expect(await find()).toMatchObject({ archived: true })
    await s.req('DELETE', `/project/${id}/archive`)
    expect(await find()).toMatchObject({ archived: false })

    expect((await s.req('DELETE', `/project/${id}`)).status).toBe(200)
    expect(await find()).toBeUndefined()
    expect((await s.req('GET', `/project/${id}/entities`)).status).toBe(404)
  })

  it('clone copies tree, doc contents, root doc and tags', async () => {
    const s = setup()
    const { project_id: id } = await s.json('POST', '/project/new', { projectName: 'Src', template: 'example' })
    const tag = await s.json('POST', '/tag', { name: 'papers', color: '#123456' })
    const cl = await s.json('POST', `/project/${id}/clone`, { projectName: 'Copy', tags: [{ id: tag._id }] })
    expect(cl).toMatchObject({ name: 'Copy', owner_ref: expect.any(String) })
    const ents = await s.json('GET', `/project/${cl.project_id}/entities`)
    expect(ents.entities.map((e: any) => e.path)).toEqual(['/frog.jpg', '/main.tex', '/sample.bib'])
    const tags = await s.json('GET', '/tag')
    expect(tags.find((t: any) => t._id === tag._id).project_ids).toEqual([cl.project_id])
    const srcDocs = [...s.dos.docs.get(id)!.values()].map(d => d.lines.join('\n')).sort()
    const dstDocs = [...s.dos.docs.get(cl.project_id)!.values()].map(d => d.lines.join('\n')).sort()
    expect(dstDocs).toEqual(srcDocs)
  })

  it('settings emit the right socket events', async () => {
    const s = setup()
    const { project_id: id } = await s.json('POST', '/project/new', { projectName: 'S' })
    const ents = await s.json('GET', `/project/${id}/entities`)
    expect(ents.entities).toHaveLength(1)
    s.dos.reset()
    expect((await s.req('POST', `/project/${id}/settings`, { compiler: 'xelatex' })).status).toBe(204)
    expect((await s.req('POST', `/project/${id}/settings`, { spellCheckLanguage: 'de' })).status).toBe(204)
    expect((await s.req('POST', `/project/${id}/settings`, { compiler: 'bogus' })).status).toBe(400)
    expect(s.dos.emits(id)).toEqual([
      ['compilerUpdated', 'xelatex'],
      ['spellCheckLanguageUpdated', 'de'],
    ])
  })

  it('tags CRUD', async () => {
    const s = setup()
    const { project_id: id } = await s.json('POST', '/project/new', { projectName: 'T' })
    const t = await s.json('POST', '/tag', { name: 'x' })
    expect(t).toMatchObject({ name: 'x', project_ids: [] })
    expect((await s.req('POST', `/tag/${t._id}/projects`, { projectIds: [id] })).status).toBe(204)
    expect((await s.json('POST', '/api/project', { filters: { tag: 'x' } })).projects.map((p: any) => p.id)).toEqual([id])
    expect((await s.req('POST', `/tag/${t._id}/edit`, { name: 'y', color: '#abcdef' })).status).toBe(204)
    expect((await s.req('POST', `/tag/${t._id}/projects/remove`, { projectIds: [id] })).status).toBe(204)
    expect((await s.json('GET', '/tag')).find((x: any) => x._id === t._id)).toMatchObject({ name: 'y', color: '#abcdef', project_ids: [] })
    expect((await s.req('DELETE', `/tag/${t._id}`)).status).toBe(204)
    expect((await s.json('GET', '/tag')).find((x: any) => x._id === t._id)).toBeUndefined()
  })

  it('user settings + spelling', async () => {
    const s = setup()
    expect((await s.req('POST', '/user/settings', { fontSize: 14 })).status).toBe(200)
    expect((await s.req('POST', '/user/settings', { first_name: 'Ada' })).status).toBe(200)
    await s.req('POST', '/spelling/learn', { word: 'Cloudleaf' })
    expect(await s.json('GET', '/spelling/dict')).toContain('Cloudleaf')
    await s.req('POST', '/spelling/unlearn', { word: 'Cloudleaf' })
    expect(await s.json('GET', '/spelling/dict')).not.toContain('Cloudleaf')
    const me = await s.json('GET', '/user/personal_info')
    expect(me.first_name).toBe('Ada')
  })
})
