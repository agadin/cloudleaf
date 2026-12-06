import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { indexDocs, matchLines } from '../../src/api/search-index'
import { setup } from './helpers'

async function newProject(s: ReturnType<typeof setup>, name: string) {
  const { project_id } = await s.json('POST', '/project/new', { projectName: name, template: 'none' })
  const root = await env.DB.prepare("SELECT id FROM entities WHERE project_id = ? AND type = 'doc' AND name = 'main.tex'").bind(project_id).first<{ id: string }>()
  return { id: project_id as string, mainId: root!.id }
}

describe('master search (/api/cloudleaf/search)', () => {
  it('finds project names, file paths and doc contents with line numbers (lazy backfill)', async () => {
    const s = setup()
    const tag = `zq${Date.now().toString(36)}`
    const p = await newProject(s, `Quantum ${tag} paper`)
    // a nested doc
    const folder = await s.json('POST', `/project/${p.id}/folder`, { name: 'sections', parent_folder_id: null })
    const doc = await s.json('POST', `/project/${p.id}/doc`, { name: `intro-${tag}.tex`, parent_folder_id: folder._id })
    s.dos.docs.get(p.id)!.set(doc._id, { lines: ['\\section{Intro}', `We study the ${tag}Effect here.`, 'nothing', `again ${tag.toUpperCase()}EFFECT`], version: 1, ranges: {} })

    const r = await s.json('GET', `/api/cloudleaf/search?q=${tag}`)
    expect(r.query).toBe(tag)
    expect(r.projects.map((x: any) => x.id)).toEqual([p.id])
    expect(r.files).toEqual([{ projectId: p.id, projectName: `Quantum ${tag} paper`, id: doc._id, type: 'doc', path: `sections/intro-${tag}.tex` }])
    const hit = r.content.find((x: any) => x.docId === doc._id)
    expect(hit).toMatchObject({ projectId: p.id, path: `sections/intro-${tag}.tex`, total: 2 })
    expect(hit.matches.map((m: any) => m.line)).toEqual([2, 4])
    const m0 = hit.matches[0]
    expect(m0.text.slice(m0.ranges[0][0], m0.ranges[0][1])).toBe(tag)

    // path search with a slash
    const r2 = await s.json('GET', `/api/cloudleaf/search?q=${encodeURIComponent(`sections/intro-${tag}`)}`)
    expect(r2.files.map((f: any) => f.id)).toEqual([doc._id])
  })

  it('updates via indexDocs (the ProjectDO hook) and drops deleted docs / projects', async () => {
    const s = setup()
    const p = await newProject(s, 'Index updates')
    const word = `wq${Date.now().toString(36)}x`
    await s.json('GET', '/api/cloudleaf/search?q=warmup') // backfill
    expect((await s.json('GET', `/api/cloudleaf/search?q=${word}`)).content).toEqual([])

    await indexDocs(env.DB, p.id, [{ id: p.mainId, text: `line one\n\\cite{${word}}` }])
    let r = await s.json('GET', `/api/cloudleaf/search?q=${word}`)
    expect(r.content).toHaveLength(1)
    expect(r.content[0]).toMatchObject({ docId: p.mainId, path: 'main.tex', matches: [{ line: 2 }] })

    await indexDocs(env.DB, p.id, [{ id: p.mainId, text: null }])
    r = await s.json('GET', `/api/cloudleaf/search?q=${word}`)
    expect(r.content).toEqual([])

    await indexDocs(env.DB, p.id, [{ id: p.mainId, text: word }])
    expect((await s.req('DELETE', `/project/${p.id}`)).status).toBe(200)
    r = await s.json('GET', `/api/cloudleaf/search?q=${word}`)
    expect(r.content).toEqual([])
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM doc_search WHERE project_id = ?').bind(p.id).first('n')).toBe(0)
  })

  it('handles short queries, special characters and empty queries', async () => {
    const s = setup()
    const p = await newProject(s, 'Specials')
    await indexDocs(env.DB, p.id, [{ id: p.mainId, text: 'a "quoted" 100%_done\n\\alpha_{x}' }])
    await env.DB.prepare('INSERT OR REPLACE INTO search_index_state (project_id, indexed_at) VALUES (?, ?)').bind(p.id, Date.now()).run()
    expect((await s.json('GET', '/api/cloudleaf/search?q=')).projects).toEqual([])
    const q1 = await s.json('GET', `/api/cloudleaf/search?q=${encodeURIComponent('"quoted"')}`)
    expect(q1.content.find((x: any) => x.projectId === p.id)?.matches[0].line).toBe(1)
    const q2 = await s.json('GET', `/api/cloudleaf/search?q=${encodeURIComponent('%_d')}`)
    expect(q2.content.find((x: any) => x.projectId === p.id)?.matches[0].line).toBe(1)
    const q3 = await s.json('GET', `/api/cloudleaf/search?q=${encodeURIComponent('\\alpha')}`)
    expect(q3.content.find((x: any) => x.projectId === p.id)?.matches[0].line).toBe(2)
    const q4 = await s.json('GET', `/api/cloudleaf/search?q=${encodeURIComponent('_{')}`) // 2 chars: LIKE scan
    expect(q4.content.find((x: any) => x.projectId === p.id)?.matches[0].line).toBe(2)
  })

  it("scopes content search to accessible projects before LIMIT (foreign matches can't crowd out / leak)", async () => {
    const s = setup()
    const p = await newProject(s, 'Mine')
    const word = `fq${Date.now().toString(36)}`
    await indexDocs(env.DB, p.id, [{ id: p.mainId, text: `mine has ${word}` }])
    await env.DB.prepare('INSERT OR REPLACE INTO search_index_state (project_id, indexed_at) VALUES (?, ?)').bind(p.id, Date.now()).run()

    const strip = (r: any) => r.content.filter((x: any) => x.projectId === p.id)
    const before = await s.json('GET', `/api/cloudleaf/search?q=${word}`)
    const shortBefore = await s.json('GET', `/api/cloudleaf/search?q=${word.slice(0, 2)}`)
    expect(before.content.map((x: any) => x.docId)).toEqual([p.mainId])

    // another user's private project with > 300 matching docs (inserted ahead of ours in the FTS table)
    const otherUser = `u-other-${word}`
    const otherProject = `p-other-${word}`
    await env.DB.prepare("INSERT INTO users (id, email, sign_up_date) VALUES (?, ?, ?)").bind(otherUser, `${otherUser}@example.com`, Date.now()).run()
    await env.DB.prepare('INSERT INTO projects (id, name, owner_id, created, last_updated) VALUES (?, ?, ?, ?, ?)').bind(otherProject, 'Secret', otherUser, Date.now(), Date.now()).run()
    // move our row to the end so foreign rows come first in scan order
    await indexDocs(env.DB, otherProject, Array.from({ length: 350 }, (_, i) => ({ id: `d-other-${word}-${i}`, text: `secret ${word} ${i}` })))
    await indexDocs(env.DB, p.id, [{ id: p.mainId, text: `mine has ${word}` }])

    const after = await s.json('GET', `/api/cloudleaf/search?q=${word}`)
    expect(after.content.map((x: any) => x.docId)).toEqual([p.mainId])
    expect(after.content).toEqual(before.content)
    // LIKE branch (< 3 chars)
    const shortAfter = await s.json('GET', `/api/cloudleaf/search?q=${word.slice(0, 2)}`)
    expect(strip(shortAfter)).toEqual(strip(shortBefore))
    expect(shortAfter.content.some((x: any) => x.projectId === otherProject)).toBe(false)
  })

  it('reindex endpoint rebuilds from the ProjectDO', async () => {
    const s = setup()
    const p = await newProject(s, 'Reindex me')
    const word = `rq${Date.now().toString(36)}`
    s.dos.docs.get(p.id)!.set(p.mainId, { lines: ['x', word], version: 2, ranges: {} })
    expect(await s.json('POST', '/api/cloudleaf/search/reindex', { projectId: p.id })).toEqual({ indexed: 1 })
    const r = await s.json('GET', `/api/cloudleaf/search?q=${word}`)
    expect(r.content[0]).toMatchObject({ docId: p.mainId, matches: [{ line: 2 }] })
  })
})

describe('matchLines', () => {
  it('windows long lines and reports ranges', () => {
    const long = 'x'.repeat(300) + 'needle' + 'y'.repeat(300)
    const { matches, total } = matchLines(`a\n${long}\nNeedle needle`, 'needle', 5)
    expect(total).toBe(2)
    expect(matches[0].line).toBe(2)
    expect(matches[0].text.length).toBeLessThanOrEqual(162)
    const [s0, e0] = matches[0].ranges[0]
    expect(matches[0].text.slice(s0, e0)).toBe('needle')
    expect(matches[1].ranges).toEqual([[0, 6], [7, 13]])
  })
})
