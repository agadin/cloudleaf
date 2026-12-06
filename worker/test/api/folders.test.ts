import { describe, expect, it } from 'vitest'
import { setup } from './helpers'

describe('dashboard folders (/api/cloudleaf/folders)', () => {
  it('creates nested folders, renames, moves, rejects cycles and duplicates', async () => {
    const s = setup()
    const a = await s.json('POST', '/api/cloudleaf/folders', { name: '  Papers  ' })
    expect(a).toMatchObject({ name: 'Papers', parentId: null })
    expect(a.id).toMatch(/^[0-9a-f]{24}$/)
    const b = await s.json('POST', '/api/cloudleaf/folders', { name: '2026', parentId: a.id })
    const c = await s.json('POST', '/api/cloudleaf/folders', { name: 'Drafts', parentId: b.id })
    expect(b.parentId).toBe(a.id)

    expect((await s.req('POST', '/api/cloudleaf/folders', { name: '' })).status).toBe(400)
    expect((await s.req('POST', '/api/cloudleaf/folders', { name: 'x', parentId: 'ffffffffffffffffffffffff' })).status).toBe(400)
    expect((await s.req('POST', '/api/cloudleaf/folders', { name: 'papers' })).status).toBe(400) // case-insensitive duplicate

    const renamed = await s.json('PATCH', `/api/cloudleaf/folders/${b.id}`, { name: '2027' })
    expect(renamed).toMatchObject({ id: b.id, name: '2027', parentId: a.id })

    // cycle: a → under its own grandchild
    const cyc = await s.req('PATCH', `/api/cloudleaf/folders/${a.id}`, { parentId: c.id })
    expect(cyc.status).toBe(400)
    expect((await s.req('PATCH', `/api/cloudleaf/folders/${a.id}`, { parentId: a.id })).status).toBe(400)

    // move Drafts to top level
    const moved = await s.json('PATCH', `/api/cloudleaf/folders/${c.id}`, { parentId: null })
    expect(moved.parentId).toBeNull()

    const list = await s.json('GET', '/api/cloudleaf/folders')
    const mine = list.folders.filter((f: any) => [a.id, b.id, c.id].includes(f.id))
    expect(mine.map((f: any) => [f.name, f.parentId])).toEqual(
      expect.arrayContaining([['Papers', null], ['2027', a.id], ['Drafts', null]]),
    )
    expect((await s.req('PATCH', '/api/cloudleaf/folders/ffffffffffffffffffffffff', { name: 'z' })).status).toBe(404)
    expect((await s.json('POST', `/api/cloudleaf/folders/${c.id}`, { name: 'Drafts2' })).name).toBe('Drafts2') // POST alias
  })

  it('limits nesting depth', async () => {
    const s = setup()
    let parentId: string | null = null
    for (let i = 0; i < 8; i++) parentId = (await s.json('POST', '/api/cloudleaf/folders', { name: `depth-${i}`, parentId })).id
    expect((await s.req('POST', '/api/cloudleaf/folders', { name: 'too deep', parentId })).status).toBe(400)
  })

  it('moves projects into folders, back to top level, and cleans up on folder/project delete', async () => {
    const s = setup()
    const { project_id: p1 } = await s.json('POST', '/project/new', { projectName: 'Folder P1' })
    const { project_id: p2 } = await s.json('POST', '/project/new', { projectName: 'Folder P2' })
    const top = await s.json('POST', '/api/cloudleaf/folders', { name: 'Top for delete' })
    const sub = await s.json('POST', '/api/cloudleaf/folders', { name: 'Sub', parentId: top.id })
    const subsub = await s.json('POST', '/api/cloudleaf/folders', { name: 'SubSub', parentId: sub.id })

    expect((await s.req('POST', '/api/cloudleaf/folders/move-projects', { projectIds: [p1, p2], folderId: subsub.id })).status).toBe(204)
    let list = await s.json('GET', '/api/cloudleaf/folders')
    expect(list.assignments[p1]).toBe(subsub.id)
    expect(list.assignments[p2]).toBe(subsub.id)

    // move p2 back to top level
    expect((await s.req('POST', '/api/cloudleaf/folders/move-projects', { projectIds: [p2], folderId: null })).status).toBe(204)
    list = await s.json('GET', '/api/cloudleaf/folders')
    expect(list.assignments[p2]).toBeUndefined()

    // bad requests
    expect((await s.req('POST', '/api/cloudleaf/folders/move-projects', { projectIds: [], folderId: null })).status).toBe(400)
    expect((await s.req('POST', '/api/cloudleaf/folders/move-projects', { projectIds: [p1], folderId: 'ffffffffffffffffffffffff' })).status).toBe(400)
    expect((await s.req('POST', '/api/cloudleaf/folders/move-projects', { projectIds: ['ffffffffffffffffffffffff'], folderId: null })).status).toBe(404)

    // deleting "Sub" deletes SubSub too; its projects move up to "Top for delete"
    expect((await s.req('DELETE', `/api/cloudleaf/folders/${sub.id}`)).status).toBe(204)
    list = await s.json('GET', '/api/cloudleaf/folders')
    expect(list.folders.map((f: any) => f.id)).not.toContain(sub.id)
    expect(list.folders.map((f: any) => f.id)).not.toContain(subsub.id)
    expect(list.assignments[p1]).toBe(top.id)

    // deleting a top-level folder unfiles its projects
    expect((await s.req('DELETE', `/api/cloudleaf/folders/${top.id}`)).status).toBe(204)
    list = await s.json('GET', '/api/cloudleaf/folders')
    expect(list.assignments[p1]).toBeUndefined()
    expect((await s.req('DELETE', `/api/cloudleaf/folders/${top.id}`)).status).toBe(404)

    // deleted projects disappear from assignments
    const f = await s.json('POST', '/api/cloudleaf/folders', { name: 'Holder' })
    await s.req('POST', '/api/cloudleaf/folders/move-projects', { projectIds: [p1], folderId: f.id })
    expect((await s.req('DELETE', `/project/${p1}`)).status).toBe(200)
    list = await s.json('GET', '/api/cloudleaf/folders')
    expect(list.assignments[p1]).toBeUndefined()
  })
})
