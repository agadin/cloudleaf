import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { binary, currentUserId, installFake, json, req, TestProject, TOKEN } from './helpers'
import type { FakeGitHub } from './fake-github'

const REPO = 'octo/thesis'
let gh: FakeGitHub
let sleeps: number[]
let clock: { advance: (ms: number) => void }
let userId: string

const stub = () => env.GITSYNC_DO.getByName(`user:${userId}`)
const linkRow = (projectId: string) => env.DB.prepare('SELECT * FROM gitsync_links WHERE project_id = ?').bind(projectId).first<any>()
const writes = () => gh.log.filter(l => l.method !== 'GET')

beforeEach(async () => {
  ;({ gh, sleeps, clock } = installFake())
  userId = await currentUserId()
  // DO storage outlives a single test: reset its bookkeeping
  await runInDurableObject(stub(), async (_i, state) => {
    for (const t of ['pending', 'manifest', 'uploaded', 'bk_cache', 'kv']) state.storage.sql.exec(`DELETE FROM ${t}`)
    await state.storage.deleteAlarm()
  })
  await env.DB.prepare('DELETE FROM gitsync_links').run()
  await env.DB.prepare('DELETE FROM gitsync_backups').run()
  await env.DB.prepare('DELETE FROM projects').run()
  await json('POST', '/user/github-sync/token', { token: TOKEN })
})

async function sampleProject() {
  const p = await TestProject.create('My Thesis', userId)
  await p.doc('main.tex', '\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}')
  await p.doc('chapters/intro.tex', 'Intro ✓ — unicode')
  await p.doc('refs.bib', '@article{a, title={A}}')
  await p.file('images/frog.jpg', binary(1))
  await p.file('images/logo.png', binary(2))
  await p.file('old.pdf', binary(3))
  return p
}

describe('PAT linking', () => {
  it('validates the token with GitHub, stores it encrypted, reports status', async () => {
    expect(await json('GET', '/user/github-sync/status')).toBe(true)
    expect(await json('GET', '/user/github-sync/token')).toMatchObject({ linked: true, login: 'octo' })
    const bad = await req('POST', '/user/github-sync/token', { token: 'github_pat_11ZZZZZZZZZZZZZZZZZZZZ_invalidinvalidinvalid' })
    expect(bad.status).toBe(400)
    expect((await bad.json<any>()).message).toMatch(/rejected/)
    expect(await json('GET', '/user/github-sync/orgs')).toEqual({ user: 'octo', orgs: [] })
    await json('POST', '/user/github-sync/unlink')
    expect(await json('GET', '/user/github-sync/status')).toBe(false)
  })

  it('OAuth entry points redirect to the PAT form', async () => {
    const res = await req('GET', '/user/github-sync/oauth2')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/user/settings#github-sync')
  })
})

describe('project push', () => {
  it('first export into an existing repo: binaries uploaded, text inlined, README kept', async () => {
    await gh.addRepo(REPO)
    const p = await sampleProject()
    expect(await json('GET', `/project/${p.id}/github-sync/state`)).toEqual({ mergeStatus: 'need-export', ownerEmail: null })

    gh.resetLog()
    const out = await json('POST', `/project/${p.id}/github-sync/export`, { repoFullName: REPO, schedule: 'off' })
    expect(out.result).toMatchObject({ status: 'ok' })
    expect(gh.files(REPO)).toEqual({
      'README.md': `# ${REPO}\n`,
      'chapters/intro.tex': 'Intro ✓ — unicode',
      'images/frog.jpg': expect.any(String),
      'images/logo.png': expect.any(String),
      'main.tex': '\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}',
      'old.pdf': expect.any(String),
      'refs.bib': '@article{a, title={A}}',
    })
    expect(gh.fileBytes(REPO, 'images/frog.jpg')).toEqual(binary(1))
    // 3 binary uploads, 1 tree, 1 commit, 1 ref update — text docs went inline
    expect(gh.calls('POST', /git\/blobs$/)).toHaveLength(3)
    expect(gh.calls('POST', /git\/trees$/)).toHaveLength(1)
    expect(gh.calls('POST', /git\/trees$/)[0].body.tree.filter((e: any) => 'content' in e)).toHaveLength(3)
    expect(gh.calls('PATCH')).toHaveLength(1)
    const head = gh.head(REPO)!
    expect(gh.commit(head).message).toMatch(/^Initial import from Cloudleaf\n\nPushed by Cloudleaf \d+\.\d+\.\d+ at \d{4}-\d\d-\d\dT/)
    expect(gh.commit(head).parents).toHaveLength(1) // on top of the existing history

    const state = await json('GET', `/project/${p.id}/github-sync/state`)
    expect(state).toMatchObject({ mergeStatus: 'clean', repoFullName: REPO, defaultBranchName: 'main', cloudleaf: { status: 'ok', lastCommitSha: head } })
    const overview = await json('GET', `/project/${p.id}/github-sync/merge/overview`)
    expect(overview).toMatchObject({ diverged: false, isProjectUpdated: true, commits: [{ sha: head }, expect.anything()] })
  })

  it('incremental push: one changed doc + one new image + one deleted file; then a no-op', async () => {
    await gh.addRepo(REPO)
    const p = await sampleProject()
    await json('POST', `/project/${p.id}/github-sync/export`, { repoFullName: REPO })
    const first = gh.head(REPO)!

    await p.doc('chapters/intro.tex', 'Intro, revised')
    const imgHash = await p.file('images/new.png', binary(9))
    await p.remove('old.pdf')
    gh.resetLog()
    const r = await json('POST', `/project/${p.id}/github-sync/merge`, { message: 'Revise intro' })
    expect(r).toMatchObject({ mergeStatus: 'clean', repoFullName: REPO, cloudleaf: { status: 'ok', result: { status: 'ok' } } })

    const files = gh.files(REPO)
    expect(files['chapters/intro.tex']).toBe('Intro, revised')
    expect(files['old.pdf']).toBeUndefined()
    expect(files['README.md']).toBeDefined() // never pushed by us → kept
    expect(gh.fileBytes(REPO, 'images/new.png')).toEqual(binary(9))
    // only the new image is uploaded; the tree carries 1 inline doc, 1 sha ref, 1 delete
    const blobs = gh.calls('POST', /git\/blobs$/)
    expect(blobs).toHaveLength(1)
    const tree = gh.calls('POST', /git\/trees$/)[0].body
    expect(tree.base_tree).toBe(gh.commit(first).tree)
    expect(tree.tree).toEqual(
      expect.arrayContaining([
        { path: 'chapters/intro.tex', mode: '100644', type: 'blob', content: 'Intro, revised' },
        { path: 'images/new.png', mode: '100644', type: 'blob', sha: imgHash },
        { path: 'old.pdf', mode: '100644', type: 'blob', sha: null },
      ]),
    )
    expect(tree.tree).toHaveLength(3)
    const second = gh.head(REPO)!
    expect(gh.commit(second).parents).toEqual([first])
    expect(gh.commit(second).message).toMatch(/^Revise intro\n/)

    // no-op: nothing changed → one GET (branch head), no writes, no new commit
    gh.resetLog()
    const again = await json('POST', `/project/${p.id}/github-sync/merge`, {})
    expect(again.cloudleaf.result).toMatchObject({ status: 'ok', noop: true })
    expect(gh.head(REPO)).toBe(second)
    expect(writes()).toHaveLength(0)
    expect(gh.log.map(l => l.path)).toEqual([`/repos/${REPO}/git/ref/heads/main`, `/repos/${REPO}/git/commits/${second}`])
  })

  it('re-plans when GitHub moved meanwhile, keeping foreign files', async () => {
    await gh.addRepo(REPO)
    const p = await sampleProject()
    await json('POST', `/project/${p.id}/github-sync/export`, { repoFullName: REPO })
    await gh.commitFiles(REPO, 'main', { 'LICENSE': 'MIT', 'main.tex': 'edited on github' }, 'edit on GitHub')
    const r = await json('POST', `/project/${p.id}/github-sync/merge`, {})
    expect(r.cloudleaf.result.status).toBe('ok')
    const files = gh.files(REPO)
    expect(files['LICENSE']).toBe('MIT')
    expect(files['main.tex']).toMatch(/^\\documentclass/) // Cloudleaf is the source of truth for its files
  })

  it('creates a repo when the token allows it, and explains when it does not', async () => {
    const p = await sampleProject()
    const out = await json('POST', `/project/${p.id}/github-sync/export`, { name: 'My Thesis', isPublic: false, branchName: 'main' })
    expect(out).toMatchObject({ repoFullName: 'octo/My-Thesis', defaultBranchName: 'main', result: { status: 'ok' } })
    expect(gh.files('octo/My-Thesis')['main.tex']).toBeDefined()

    gh.canCreateRepos = false
    const p2 = await TestProject.create('Other', userId)
    const res = await req('POST', `/project/${p2.id}/github-sync/export`, { name: 'Other' })
    expect(res.status).toBe(422)
    expect((await res.json<any>()).message).toMatch(/cannot create repositories/)
  })

  it('initialises an empty repository and pushes to a new branch', async () => {
    await gh.addRepo('octo/empty', { empty: true })
    const p = await sampleProject()
    const out = await json('POST', `/project/${p.id}/github-sync/export`, { repoFullName: 'octo/empty', branchName: 'cloudleaf' })
    expect(out.result.status).toBe('ok')
    expect(Object.keys(gh.files('octo/empty', 'cloudleaf'))).toContain('main.tex')
  })

  it('surfaces errors: unknown repo on link, revoked token on push', async () => {
    const p = await sampleProject()
    const res = await req('POST', `/project/${p.id}/github-sync/export`, { repoFullName: 'octo/nope' })
    expect(res.status).toBe(422)
    expect((await res.json<any>()).message).toMatch(/not found or the token cannot access it/)

    await gh.addRepo(REPO)
    await json('POST', `/project/${p.id}/github-sync/export`, { repoFullName: REPO })
    gh.tokens.clear() // token revoked on GitHub
    await p.doc('main.tex', 'changed')
    const push = await req('POST', `/project/${p.id}/github-sync/merge`, {})
    expect(push.status).toBe(422)
    expect((await push.json<any>()).message).toMatch(/rejected the access token/)
    expect(await linkRow(p.id)).toMatchObject({ status: 'error', last_error: expect.stringMatching(/rejected/) })
    expect(await json('GET', '/user/github-sync/status')).toBe(false)
  })

  it('unlink forgets the link', async () => {
    await gh.addRepo(REPO)
    const p = await sampleProject()
    await json('POST', `/project/${p.id}/github-sync/export`, { repoFullName: REPO })
    await json('DELETE', `/project/${p.id}/github-sync`)
    expect(await json('GET', `/project/${p.id}/github-sync/state`)).toMatchObject({ mergeStatus: 'need-export' })
  })
})

describe('rate limits and batching', () => {
  it('retries inline on a short Retry-After', async () => {
    await gh.addRepo(REPO)
    const p = await sampleProject()
    gh.failNext((m, path) => m === 'POST' && path.endsWith('/git/blobs'), 403, 'You have exceeded a secondary rate limit.', { 'retry-after': '1' })
    const out = await json('POST', `/project/${p.id}/github-sync/export`, { repoFullName: REPO })
    expect(out.result.status).toBe('ok')
    expect(sleeps).toEqual([1000])
    expect(gh.calls('POST', /git\/blobs$/).map(c => c.status)).toEqual([403, 201, 201, 201])
  })

  it('defers to an alarm on a long Retry-After and resumes without re-uploading', async () => {
    await gh.addRepo(REPO)
    const p = await sampleProject()
    gh.failNext((m, path) => m === 'POST' && path.endsWith('/git/blobs'), 429, 'secondary rate limit', { 'retry-after': '120' })
    // first blob succeeds, second one hits the limit
    let n = 0
    const orig = gh.failures[0].match
    gh.failures[0].match = (m, path) => orig(m, path) && ++n === 2
    const out = await json('POST', `/project/${p.id}/github-sync/export`, { repoFullName: REPO })
    expect(out.result).toMatchObject({ status: 'rate_limited' })
    expect(out.result.retryAt).toBeGreaterThan(Date.now() + 100_000)
    expect(await linkRow(p.id)).toMatchObject({ status: 'rate_limited', last_error: expect.stringMatching(/rate limit/) })
    const st = await stub().debugState()
    expect(st.pending).toHaveLength(1)
    expect(st.alarm).toBe(st.pending[0].due_at)

    gh.resetLog()
    clock.advance(121_000)
    expect(await runDurableObjectAlarm(stub())).toBe(true)
    expect(await linkRow(p.id)).toMatchObject({ status: 'ok', last_error: null })
    // 1 blob was uploaded before the limit; only the other 2 are uploaded now
    expect(gh.calls('POST', /git\/blobs$/)).toHaveLength(2)
    expect(gh.fileBytes(REPO, 'old.pdf')).toEqual(binary(3))
    expect((await stub().debugState()).pending).toHaveLength(0)
  })

  it('splits a big first export across alarms (write budget)', async () => {
    ;({ gh, clock } = installFake({ maxWrites: 6, continueDelaySec: 65 }))
    await gh.addRepo(REPO)
    const p = await TestProject.create('Pictures', userId)
    await p.doc('main.tex', 'pics')
    for (let i = 0; i < 10; i++) await p.file(`img/${i}.png`, binary(100 + i))
    const out = await json('POST', `/project/${p.id}/github-sync/export`, { repoFullName: REPO })
    expect(out.result).toMatchObject({ status: 'pending', uploaded: 3, remaining: 7 })
    expect(await linkRow(p.id)).toMatchObject({ status: 'pending' })
    expect(JSON.parse((await linkRow(p.id)).progress_json)).toMatchObject({ uploaded: 3, remaining: 7 })

    let runs = 0
    while ((await linkRow(p.id)).status === 'pending' && runs < 10) {
      clock.advance(66_000)
      await runDurableObjectAlarm(stub())
      runs++
    }
    expect(await linkRow(p.id)).toMatchObject({ status: 'ok' })
    expect(runs).toBe(3) // 3 + 4 + 3 (the last run also has to fit tree/commit/ref)
    expect(gh.calls('POST', /git\/blobs$/)).toHaveLength(10) // every blob uploaded exactly once
    expect(Object.keys(gh.files(REPO))).toHaveLength(12)
  })
})

describe('schedules', () => {
  it('hourly schedule arms the alarm and the alarm pushes', async () => {
    await gh.addRepo(REPO)
    const p = await sampleProject()
    await json('POST', `/project/${p.id}/github-sync/export`, { repoFullName: REPO })
    const s = await json('POST', `/project/${p.id}/github-sync/settings`, { schedule: 'hourly' })
    expect(s.schedule).toBe('hourly')
    expect(s.nextRunAt).toBeGreaterThan(Date.now() + 3_500_000)
    expect((await stub().debugState()).alarm).toBe(s.nextRunAt)

    await p.doc('main.tex', 'scheduled change')
    await env.DB.prepare('UPDATE gitsync_links SET next_run_at = ? WHERE project_id = ?').bind(Date.now() - 1000, p.id).run()
    await runDurableObjectAlarm(stub())
    expect(gh.files(REPO)['main.tex']).toBe('scheduled change')
    expect(gh.commit(gh.head(REPO)!).message).toMatch(/^Scheduled push from Cloudleaf/)
    const row = await linkRow(p.id)
    expect(row.next_run_at).toBeGreaterThan(Date.now() + 3_500_000)
    expect((await stub().debugState()).alarm).toBe(row.next_run_at)

    await json('POST', `/project/${p.id}/github-sync/settings`, { schedule: 'off' })
    expect((await stub().debugState()).alarm).toBeNull()
  })

  it('rejects bad schedules', async () => {
    await gh.addRepo(REPO)
    const p = await sampleProject()
    await json('POST', `/project/${p.id}/github-sync/export`, { repoFullName: REPO })
    expect((await req('POST', `/project/${p.id}/github-sync/settings`, { schedule: 'weekly' })).status).toBe(400)
  })
})

describe('backup repo', () => {
  it('pushes all projects under projects/<slug>/ and skips unchanged sub-trees', async () => {
    await gh.addRepo('octo/backup')
    const a = await sampleProject()
    const b = await TestProject.create('Notes', userId, 20 * 3_600_000)
    await b.doc('notes.tex', 'notes')
    await b.file('fig.png', binary(1)) // same bytes as a's frog.jpg
    const c = await TestProject.create('Notes', userId, 1 * 3_600_000) // duplicate name, newer
    await c.doc('x.tex', 'x')

    const cfg = await json('POST', '/user/github-sync/backup', { repoFullName: 'octo/backup', schedule: 'daily' })
    expect(cfg).toMatchObject({ configured: true, repoFullName: 'octo/backup', branch: 'main', schedule: 'daily' })
    expect((await stub().debugState()).alarm).toBe(cfg.nextRunAt)

    const r = await json('POST', '/user/github-sync/backup/push', {})
    expect(r).toMatchObject({ status: 'ok', result: { status: 'ok' } })
    const files = gh.files('octo/backup')
    expect(Object.keys(files).sort()).toEqual([
      'README.md',
      'cloudleaf-backup.json',
      'projects/my-thesis/chapters/intro.tex',
      'projects/my-thesis/images/frog.jpg',
      'projects/my-thesis/images/logo.png',
      'projects/my-thesis/main.tex',
      'projects/my-thesis/old.pdf',
      'projects/my-thesis/refs.bib',
      `projects/notes-${c.id.slice(-6)}/x.tex`,
      'projects/notes/fig.png',
      'projects/notes/notes.tex',
    ])
    const index = JSON.parse(files['cloudleaf-backup.json'])
    expect(index.projects).toContainEqual({ id: a.id, name: 'My Thesis', slug: 'my-thesis' })
    // identical binary in two projects uploaded once
    expect(gh.calls('POST', /git\/blobs$/)).toHaveLength(3)
    expect(gh.commit(gh.head('octo/backup')!).message).toMatch(/^Backup from Cloudleaf\n\nPushed by Cloudleaf/)

    // no-op: all projects cached as unchanged → only the branch head is read
    gh.resetLog()
    const noop = await json('POST', '/user/github-sync/backup/push', {})
    expect(noop.result).toMatchObject({ status: 'ok', noop: true })
    expect(writes()).toHaveLength(0)

    // change one project: unchanged sub-trees are neither loaded nor listed
    await b.doc('notes.tex', 'notes v2')
    await b.touch()
    gh.resetLog()
    const head1 = gh.head('octo/backup')
    await json('POST', '/user/github-sync/backup/push', {})
    expect(gh.files('octo/backup')['projects/notes/notes.tex']).toBe('notes v2')
    expect(gh.commit(gh.head('octo/backup')!).parents).toEqual([head1])
    const listed = gh.calls('GET', /git\/trees\//).map(l => l.path)
    expect(listed).toHaveLength(3) // root, projects/, projects/notes (recursive)
    const tree = gh.calls('POST', /git\/trees$/)[0].body.tree
    expect(tree).toEqual([{ path: 'projects/notes/notes.tex', mode: '100644', type: 'blob', content: 'notes v2' }])

    // deleting a project removes its folder
    await env.DB.prepare('UPDATE projects SET deleted_at = ? WHERE id = ?').bind(Date.now(), c.id).run()
    await json('POST', '/user/github-sync/backup/push', {})
    const after = Object.keys(gh.files('octo/backup'))
    expect(after.some(f => f.startsWith(`projects/notes-${c.id.slice(-6)}/`))).toBe(false)
    expect(after).toContain('projects/notes/notes.tex')
    expect(JSON.parse(gh.files('octo/backup')['cloudleaf-backup.json']).projects).toHaveLength(2)
  })

  it('scheduled backup via alarm; backup errors are surfaced', async () => {
    await gh.addRepo('octo/backup')
    await sampleProject()
    await json('POST', '/user/github-sync/backup', { repoFullName: 'octo/backup', schedule: 'hourly' })
    await env.DB.prepare('UPDATE gitsync_backups SET next_run_at = ?').bind(Date.now() - 1).run()
    await runDurableObjectAlarm(stub())
    expect(Object.keys(gh.files('octo/backup'))).toContain('projects/my-thesis/main.tex')
    expect(gh.commit(gh.head('octo/backup')!).message).toMatch(/^Scheduled backup from Cloudleaf/)

    gh.failNext((m, path) => m === 'GET' && path.includes('/git/ref/heads/'), 404, 'Not Found')
    const res = await req('POST', '/user/github-sync/backup/push', {})
    expect(res.status).toBe(422)
    expect(await json('GET', '/user/github-sync/backup')).toMatchObject({ status: 'error', lastError: expect.any(String) })
  })

  it('walks the tree when a recursive listing is truncated', async () => {
    await gh.addRepo(REPO)
    const p = await sampleProject()
    await json('POST', `/project/${p.id}/github-sync/export`, { repoFullName: REPO })
    gh.truncateRecursive = true
    await p.doc('chapters/intro.tex', 'walked')
    const r = await json('POST', `/project/${p.id}/github-sync/merge`, {})
    expect(r.cloudleaf.result.status).toBe('ok')
    expect(gh.files(REPO)['chapters/intro.tex']).toBe('walked')
    expect(gh.calls('POST', /git\/trees$/).at(-1)!.body.tree).toHaveLength(1)
  })
})
