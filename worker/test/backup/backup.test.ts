import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { unzipSync } from 'fflate'
import { backupStub } from '../../src/backup/do'
import { concat, decryptAll, fromB64url, hex, secretResolver } from '../../src/backup/format'
import { setBackupHooks } from '../../src/backup/config'
import type { BackupManifest } from '../../src/backup/remote'
import { B, TOKEN, binary, currentUserId, docs, drainAlarms, install, json, linkToken, projectContent, req, testEnv, TestProject } from './helpers'

const REPO = 'octo/cloudleaf-backups'
const td = new TextDecoder()

async function sha256hex(b: Uint8Array) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', b)))
}

let uid: string
let recoveryKey: string
let originals: TestProject[] = []
let goodWhole: Uint8Array
let ctx: ReturnType<typeof install>

async function resetAll() {
  for (const t of ['backup_config', 'backup_runs', 'backup_restores', 'projects', 'entities', 'tags', 'tag_projects', 'project_user_state', 'history_labels', 'project_blobs'])
    await env.DB.prepare(`DELETE FROM ${t}`).run()
  await runInDurableObject(backupStub(testEnv, uid), async (_i, state) => {
    await state.storage.deleteAlarm()
  })
}

async function makeProjects() {
  const shared = binary(42, 30_000) // used by two projects → stored once in the archive
  const a = await TestProject.create('Thesis', uid)
  const main = await a.doc('main.tex', '\\documentclass{book}\n\\begin{document}\nHello ünïcode — ✓\n\\input{chapters/intro}\n\\end{document}')
  await a.doc('chapters/intro.tex', 'Intro\r\nwith CRLF\n\n')
  await a.doc('refs.bib', '@book{x, title={T}}')
  await a.file('figures/logo.png', shared)
  await a.file('figures/big.pdf', binary(7, 55_000))
  await a.folder('empty/nested')
  await a.setRoot(main)
  const b = await TestProject.create('Paper/2026 “draft”', uid)
  await b.doc('paper.tex', '\\documentclass{article}\n' + 'lorem ipsum '.repeat(2000))
  await b.file('logo.png', shared)
  await b.file('empty.dat', new Uint8Array(0))
  const c = await TestProject.create('Empty project', uid)
  // tags, archived state, label
  await env.DB.prepare("INSERT INTO tags (id, user_id, name, color) VALUES ('t1', ?, 'Research', '#f00')").bind(uid).run()
  await env.DB.prepare("INSERT INTO tag_projects (tag_id, project_id) VALUES ('t1', ?), ('t1', ?)").bind(a.id, b.id).run()
  await env.DB.prepare('INSERT INTO project_user_state (project_id, user_id, archived, trashed) VALUES (?, ?, 1, 0)').bind(b.id, uid).run()
  await env.DB.prepare("INSERT INTO history_labels (id, project_id, comment, version, user_id, created_at) VALUES ('l1', ?, 'submitted', 3, ?, 1)").bind(a.id, uid).run()
  return [a, b, c]
}

/** Reassemble the latest backup from the fake repo: manifest + concatenated parts. */
function latestBackup() {
  const files = ctx.gh.files(REPO)
  const manifests = Object.keys(files).filter(p => p.endsWith('.manifest.json')).sort()
  const mpath = manifests.at(-1)!
  const manifest = JSON.parse(files[mpath]) as BackupManifest
  const dir = mpath.slice(0, mpath.lastIndexOf('/'))
  const parts = manifest.parts.map(p => ctx.gh.fileBytes(REPO, `${dir}/${p.name}`))
  return { mpath, manifest, parts, whole: concat(parts), files }
}

beforeAll(async () => {
  ctx = install()
  uid = await currentUserId()
  await linkToken()
})

beforeEach(() => {
  // same GitHub double for the whole file (tests build on each other); default knobs
  setBackupHooks({ chunkSize: 4096, githubPart: 40_000, stagingPart: 5 * 1024 * 1024, kickDelayMs: 3_600_000, now: () => Date.now() + ctx.clock.offset })
})

describe('setup', () => {
  it('status before setup; setup creates the repo and returns the recovery key once', async () => {
    await resetAll()
    let st = await json('GET', `${B}/status`)
    expect(st.configured).toBe(false)
    expect(st.github).toEqual({ linked: true, login: 'octo' })
    const r = await json('POST', `${B}/setup`, { createRepo: 'cloudleaf-backups', keyMode: 'stored', schedule: 'daily' })
    expect(r.repo).toBe(REPO)
    expect(fromB64url(r.recoveryKey)).toHaveLength(32)
    expect(r.fingerprint).toMatch(/^([0-9a-f]{4}-){7}[0-9a-f]{4}$/)
    recoveryKey = r.recoveryKey
    st = await json('GET', `${B}/status`)
    expect(st.config).toMatchObject({ repo: REPO, branch: 'main', schedule: 'daily', retention: 10, keyMode: 'stored', keyFingerprint: r.fingerprint, keyConfirmed: false })
    expect(JSON.stringify(st)).not.toContain(recoveryKey) // never returned again
    const row = await env.DB.prepare('SELECT key_enc FROM backup_config').first<{ key_enc: string }>()
    expect(row!.key_enc).toMatch(/^v1\.w\./)
    expect(row!.key_enc).not.toContain(recoveryKey)
    // second setup refused
    expect((await req('POST', `${B}/setup`, { repo: REPO, keyMode: 'stored', schedule: 'off' })).status).toBe(409)
    await json('POST', `${B}/confirm-key`, { fingerprint: r.fingerprint })
    expect((await json('GET', `${B}/status`)).config.keyConfirmed).toBe(true)
    // schedule armed the DO alarm at next_run_at
    const alarm = await runInDurableObject(backupStub(testEnv, uid), (_i, s) => s.storage.getAlarm())
    expect(Math.abs(alarm! - st.config.nextRunAt)).toBeLessThan(2000)
    // repo listing via the PAT
    expect((await json('GET', `${B}/repos`)).repos.map((x: any) => x.fullName)).toContain(REPO)
  })
})

describe('backup → GitHub', () => {
  it('builds, encrypts, splits into parts across several alarms, commits manifest + README', async () => {
    originals = await makeProjects()
    setBackupHooks({ chunkSize: 4096, githubPart: 40_000, stagingPart: 5 * 1024 * 1024, kickDelayMs: 3_600_000, stepsPerInvocation: 1, now: () => Date.now() + ctx.clock.offset })
    const { run } = await json('POST', `${B}/run`, {})
    expect(run.status).toBe('queued')
    // a second click while running returns the same run
    expect((await json('POST', `${B}/run`, {})).run.id).toBe(run.id)
    const alarms = await drainAlarms()
    const st = await json('GET', `${B}/status`)
    expect(st.current).toMatchObject({ id: run.id, status: 'ok', progress: 1, projects: 3, error: null })
    expect(st.lastSuccess.id).toBe(run.id)
    expect(st.current.parts).toBeGreaterThan(2)
    expect(alarms).toBeGreaterThanOrEqual(st.current.parts) // one part per alarm (stepsPerInvocation: 1)

    const { mpath, manifest, parts, whole, files } = latestBackup()
    expect(mpath).toMatch(/^backups\/\d{4}\/\d{2}\/cloudleaf-\d{8}T\d{6}Z\.manifest\.json$/)
    expect(st.current.manifestPath).toBe(mpath)
    expect(files['backups/README.md']).toContain('clbak-decrypt.mjs')
    expect(manifest).toMatchObject({ format: 'clbak-manifest', version: 1, keyMode: 'stored', projects: 3, kdf: null, size: whole.length })
    expect(manifest.parts.map(p => p.name)).toEqual(manifest.parts.map((_p, i) => mpath.split('/').pop()!.replace('.manifest.json', `.clbak.part${String(i + 1).padStart(3, '0')}`)))
    for (const [i, p] of manifest.parts.entries()) {
      expect(parts[i].length).toBe(p.size)
      expect(p.size).toBeLessThanOrEqual(40_000)
      expect(await sha256hex(parts[i])).toBe(p.sha256)
    }
    expect(await sha256hex(whole)).toBe(manifest.sha256)
    // GitHub never sees plaintext: no project name / doc text in any pushed file
    const all = td.decode(whole) + JSON.stringify(files)
    expect(all).not.toContain('Thesis')
    expect(all).not.toContain('lorem ipsum')
    // blobs went through the git data API, staging object deleted
    expect(ctx.gh.calls('POST', /\/git\/blobs$/).length).toBe(manifest.parts.length)
    expect((await env.BLOBS.list({ prefix: `backup-staging/${uid}/out/` })).objects).toHaveLength(0)

    // decrypt with the recovery key → zip with everything
    const zip = unzipSync(await decryptAll(secretResolver({ key: fromB64url(recoveryKey) }), whole))
    const index = JSON.parse(td.decode(zip['cloudleaf-backup.json']))
    expect(index.projects.map((p: any) => p.name)).toEqual(['Thesis', 'Paper/2026 “draft”', 'Empty project'])
    const thesisDir = index.projects[0].dir
    expect(td.decode(zip[`${thesisDir}/files/chapters/intro.tex`])).toBe('Intro\r\nwith CRLF\n\n')
    const meta = JSON.parse(td.decode(zip[`${thesisDir}/project.json`]))
    expect(meta).toMatchObject({ name: 'Thesis', compiler: 'xelatex', rootDocPath: 'main.tex', tags: ['Research'], labels: [{ comment: 'submitted', version: 3 }] })
    expect(meta.entities.find((e: any) => e.path === 'empty/nested')).toBeTruthy()
    const paperMeta = JSON.parse(td.decode(zip[`${index.projects[1].dir}/project.json`]))
    expect(paperMeta.archived).toBe(true)
    // shared binary stored once
    const logo = paperMeta.entities.find((e: any) => e.path === 'logo.png')
    expect(logo.zip).toBe(`${thesisDir}/files/figures/logo.png`)
    expect(zip[`${index.projects[1].dir}/files/logo.png`]).toBeUndefined()
    expect(JSON.parse(td.decode(zip['tags.json']))[0]).toMatchObject({ name: 'Research' })
  })

  it('reports GitHub errors and retries after rate limits', async () => {
    ctx.gh.failNext((m, p) => m === 'POST' && p.endsWith('/git/blobs'), 403, 'API rate limit exceeded', { 'x-ratelimit-remaining': '0', 'retry-after': '120' })
    const { run } = await json('POST', `${B}/run`, {})
    await runDurableObjectAlarm(backupStub(testEnv, uid))
    let st = await json('GET', `${B}/status`)
    expect(st.current.status).toBe('uploading')
    expect(st.current.phaseText).toMatch(/rate limit/)
    const alarm = await runInDurableObject(backupStub(testEnv, uid), (_i, s) => s.storage.getAlarm())
    expect(alarm! - Date.now()).toBeGreaterThan(100_000)
    await drainAlarms()
    st = await json('GET', `${B}/status`)
    expect(st.current).toMatchObject({ id: run.id, status: 'ok' })

    // revoked token → error with a readable message, staging cleaned
    ctx.gh.tokens.clear()
    await json('POST', `${B}/run`, {})
    await drainAlarms()
    st = await json('GET', `${B}/status`)
    expect(st.current.status).toBe('error')
    expect(st.current.error).toMatch(/token/)
    expect(st.lastSuccess.id).toBe(run.id)
    ctx.gh.tokens.add(TOKEN)
  })

  it('retention keeps the last N backups in the tree (older stay in git history)', async () => {
    await json('POST', `${B}/settings`, { retention: 2 })
    const commits: string[] = []
    for (let i = 0; i < 3; i++) {
      ctx.clock.advance(60_000 * (i + 1)) // distinct timestamps
      await json('POST', `${B}/run`, {})
      await drainAlarms()
      commits.push((await json('GET', `${B}/status`)).current.commitSha)
    }
    const files = Object.keys(ctx.gh.files(REPO))
    const manifests = files.filter(p => p.endsWith('.manifest.json'))
    expect(manifests).toHaveLength(2)
    const ids = new Set(files.filter(p => /cloudleaf-\d{8}T\d{6}Z/.test(p)).map(p => /cloudleaf-\d{8}T\d{6}Z/.exec(p)![0]))
    expect(ids.size).toBe(2)
    // the dropped backup is still reachable through the parent commits
    const first = ctx.gh.commit(commits[0])
    expect(first.parents).toHaveLength(1)
    expect((await json('GET', `${B}/remote`)).backups).toHaveLength(2)
    await json('POST', `${B}/settings`, { retention: 10 })
  })
})

describe('restore', () => {
  it('restores from the repository with the recovery key: identical content, suffixed names, tags', async () => {
    const before = await Promise.all(originals.map(p => projectContent(p.id)))
    const { backups } = await json('GET', `${B}/remote`)
    const { restore } = await json('POST', `${B}/restore`, { manifestPath: backups[0].manifestPath, key: recoveryKey })
    await drainAlarms()
    const st = await json('GET', `${B}/restore/${restore.id}`)
    expect(st.restore.status).toBe('ok')
    const date = new Date().toISOString().slice(0, 10)
    expect(st.restore.projects.map((p: any) => p.name)).toEqual([`Thesis (restored ${date})`, `Paper/2026 “draft” (restored ${date})`, `Empty project (restored ${date})`])
    const after = await Promise.all(st.restore.projects.map((p: any) => projectContent(p.id)))
    expect(after).toEqual(before)
    const thesis = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(st.restore.projects[0].id).first<any>()
    expect(thesis.compiler).toBe('xelatex')
    const rootName = await env.DB.prepare('SELECT name FROM entities WHERE id = ?').bind(thesis.root_doc_id).first<any>()
    expect(rootName.name).toBe('main.tex')
    const tagged = await env.DB.prepare("SELECT COUNT(*) AS n FROM tag_projects tp JOIN tags t ON t.id = tp.tag_id WHERE t.name = 'Research'").first<{ n: number }>()
    expect(tagged!.n).toBe(4)
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM tags').first<{ n: number }>())!.n).toBe(1)
    const archived = await env.DB.prepare('SELECT archived FROM project_user_state WHERE project_id = ?').bind(st.restore.projects[1].id).first<any>()
    expect(archived.archived).toBe(1)
    // staging cleaned
    expect((await env.BLOBS.list({ prefix: `backup-staging/${uid}/in/` })).objects).toHaveLength(0)
  })

  it('restores an uploaded .clbak with the stored key, resumable across alarms; blobs re-created from the archive', async () => {
    const { whole } = latestBackup()
    goodWhole = whole
    // wipe the R2 blobs so files must come from the archive (and are verified by git sha1)
    for (const o of (await env.BLOBS.list({ prefix: 'blobs/' })).objects) await env.BLOBS.delete(o.key)
    setBackupHooks({ chunkSize: 4096, githubPart: 40_000, stagingPart: 5 * 1024 * 1024, kickDelayMs: 3_600_000, stepsPerInvocation: 1, now: () => Date.now() + ctx.clock.offset })
    const init = await json('POST', `${B}/restore/upload`, { size: whole.length })
    expect(init.partSize).toBe(8 * 1024 * 1024)
    const put = await req('PUT', `${B}/restore/upload/${init.uploadId}/1`, undefined, whole)
    expect(put.status).toBe(200)
    await json('POST', `${B}/restore/upload/${init.uploadId}/complete`, {})
    const { restore } = await json('POST', `${B}/restore`, { upload: init.uploadId, useStoredKey: true })
    const rounds = await drainAlarms()
    expect(rounds).toBeGreaterThan(2)
    const st = (await json('GET', `${B}/restore/${restore.id}`)).restore
    expect(st.status).toBe('ok')
    expect(st.projects).toHaveLength(3)
    const before = await Promise.all(originals.map(p => projectContent(p.id)))
    expect(await Promise.all(st.projects.map((p: any) => projectContent(p.id)))).toEqual(before)
    expect((await env.BLOBS.list({ prefix: 'blobs/' })).objects.length).toBeGreaterThanOrEqual(3)
  })

  it('rejects a wrong key and a tampered upload without importing anything', async () => {
    const count = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM projects WHERE deleted_at IS NULL').first<{ n: number }>())!.n
    const n0 = await count()
    const { backups } = await json('GET', `${B}/remote`)
    const wrong = await json('POST', `${B}/restore`, { manifestPath: backups[0].manifestPath, key: 'A'.repeat(43) })
    await drainAlarms()
    let st = (await json('GET', `${B}/restore/${wrong.restore.id}`)).restore
    expect(st.status).toBe('error')
    expect(st.error).toMatch(/different key/)

    const { whole } = latestBackup()
    const bad = whole.slice()
    bad[Math.floor(bad.length / 2)] ^= 0x40
    const init = await json('POST', `${B}/restore/upload`, { size: bad.length })
    await req('PUT', `${B}/restore/upload/${init.uploadId}/1`, undefined, bad)
    await json('POST', `${B}/restore/upload/${init.uploadId}/complete`, {})
    const tam = await json('POST', `${B}/restore`, { upload: init.uploadId, key: recoveryKey })
    await drainAlarms()
    st = (await json('GET', `${B}/restore/${tam.restore.id}`)).restore
    expect(st.status).toBe('error')
    expect(st.error).toMatch(/modified|corrupted/)

    // truncated upload
    const init2 = await json('POST', `${B}/restore/upload`, { size: whole.length - 100 })
    await req('PUT', `${B}/restore/upload/${init2.uploadId}/1`, undefined, whole.slice(0, whole.length - 100))
    await json('POST', `${B}/restore/upload/${init2.uploadId}/complete`, {})
    const tr = await json('POST', `${B}/restore`, { upload: init2.uploadId, key: recoveryKey })
    await drainAlarms()
    st = (await json('GET', `${B}/restore/${tr.restore.id}`)).restore
    expect(st.status).toBe('error')
    expect(st.error).toMatch(/incomplete|truncated/)

    // corrupted part in the repo → checksum mismatch
    const { manifest, mpath } = latestBackup()
    const dir = mpath.slice(0, mpath.lastIndexOf('/'))
    await ctx.gh.commitFiles(REPO, 'main', { [`${dir}/${manifest.parts[0].name}`]: 'garbage' }, 'oops')
    const cor = await json('POST', `${B}/restore`, { manifestPath: mpath, key: recoveryKey })
    await drainAlarms()
    st = (await json('GET', `${B}/restore/${cor.restore.id}`)).restore
    expect(st.status).toBe('error')
    expect(st.error).toMatch(/checksum/)
    expect(await count()).toBe(n0)
  })

  it('keeps original names when restoring into an empty account', async () => {
    const whole = goodWhole
    await env.DB.prepare('UPDATE projects SET deleted_at = 1').run()
    const init = await json('POST', `${B}/restore/upload`, { size: whole.length })
    await req('PUT', `${B}/restore/upload/${init.uploadId}/1`, undefined, whole)
    await json('POST', `${B}/restore/upload/${init.uploadId}/complete`, {})
    const { restore } = await json('POST', `${B}/restore`, { upload: init.uploadId, key: recoveryKey })
    await drainAlarms()
    const st = (await json('GET', `${B}/restore/${restore.id}`)).restore
    expect(st.status).toBe('ok')
    expect(st.projects.map((p: any) => p.name)).toEqual(['Thesis', 'Paper/2026 “draft”', 'Empty project'])
  })
})

describe('schedule', () => {
  it('daily/weekly alarms create scheduled backups; off clears the alarm', async () => {
    await json('POST', `${B}/settings`, { schedule: 'weekly' })
    let st = await json('GET', `${B}/status`)
    expect(st.config.nextRunAt - Date.now()).toBeGreaterThan(6.9 * 86_400_000)
    const stub = backupStub(testEnv, uid)
    expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBe(st.config.nextRunAt)
    ctx.clock.advance(7 * 86_400_000 + 1000)
    await runDurableObjectAlarm(stub)
    await drainAlarms()
    st = await json('GET', `${B}/status`)
    expect(st.current).toMatchObject({ trigger: 'schedule', status: 'ok' })
    expect(st.config.nextRunAt - (Date.now() + ctx.clock.offset)).toBeGreaterThan(6.9 * 86_400_000)
    expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBe(st.config.nextRunAt)

    await json('POST', `${B}/settings`, { schedule: 'daily' })
    st = await json('GET', `${B}/status`)
    expect(st.config.nextRunAt - Date.now()).toBeLessThan(86_400_000 + 5000)
    await json('POST', `${B}/settings`, { schedule: 'off' })
    expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBeNull()
  })
})

describe('passphrase mode', () => {
  const PASS = 'a long and memorable passphrase'
  it('rotate to passphrase: schedule forced off, backups need the passphrase, restore with it', async () => {
    await json('POST', `${B}/settings`, { schedule: 'daily' })
    expect((await req('POST', `${B}/rotate-key`, { keyMode: 'passphrase', passphrase: 'short' })).status).toBe(400)
    const r = await json('POST', `${B}/rotate-key`, { keyMode: 'passphrase', passphrase: PASS })
    expect(r.recoveryKey).toBeNull()
    let st = await json('GET', `${B}/status`)
    expect(st.config).toMatchObject({ keyMode: 'passphrase', schedule: 'off', keyFingerprint: r.fingerprint, nextRunAt: null })
    const row = await env.DB.prepare('SELECT * FROM backup_config').first<any>()
    expect(row.key_enc).toBeNull()
    expect(JSON.stringify(row)).not.toContain(PASS)
    expect((await req('POST', `${B}/settings`, { schedule: 'daily' })).status).toBe(400)
    expect((await req('POST', `${B}/run`, {})).status).toBe(400)
    expect((await req('POST', `${B}/run`, { passphrase: 'wrong passphrase!!' })).status).toBe(403)

    // eviction between start and alarm → asks for the passphrase again
    await json('POST', `${B}/run`, { passphrase: PASS })
    await backupStub(testEnv, uid).forgetMemory()
    await drainAlarms()
    st = await json('GET', `${B}/status`)
    expect(st.current.status).toBe('error')
    expect(st.current.error).toMatch(/passphrase/)

    await json('POST', `${B}/run`, { passphrase: PASS })
    await drainAlarms()
    st = await json('GET', `${B}/status`)
    expect(st.current).toMatchObject({ status: 'ok', keyFingerprint: r.fingerprint })
    const { manifest, whole } = latestBackup()
    expect(manifest.kdf).toEqual({ alg: 'PBKDF2-HMAC-SHA256', iterations: 600_000 })
    expect(whole[7]).toBe(2)
    expect(new DataView(whole.buffer, whole.byteOffset).getUint32(12)).toBe(600_000)
    expect(JSON.stringify(await backupStub(testEnv, uid).debugState())).toContain('"runKeys":0')

    const { backups } = await json('GET', `${B}/remote`)
    expect(backups[0]).toMatchObject({ keyMode: 'passphrase', keyFingerprint: r.fingerprint })
    expect((await req('POST', `${B}/restore`, { manifestPath: backups[0].manifestPath, useStoredKey: true })).status).toBe(400)
    const { restore } = await json('POST', `${B}/restore`, { manifestPath: backups[0].manifestPath, passphrase: PASS })
    await drainAlarms()
    const rs = (await json('GET', `${B}/restore/${restore.id}`)).restore
    expect(rs.status).toBe('ok')
    expect(rs.projects).toHaveLength(3)
  })

  it('turning backups off forgets the key but keeps history', async () => {
    await json('DELETE', B)
    const st = await json('GET', `${B}/status`)
    expect(st.configured).toBe(false)
    expect(st.lastSuccess).not.toBeNull()
    expect((await req('POST', `${B}/run`, {})).status).toBe(409)
  })
})

it('docs map is shared with the mocked ProjectDO', () => {
  expect(docs.size).toBeGreaterThan(0)
})

describe('restore: archive hashes are never trusted', () => {
  // Craft a minimal archive with one project holding one file entity that declares `hash` but stores `bytes`.
  async function craftedZip(hash: string, bytes: Uint8Array) {
    const { zipSync, strToU8 } = await import('fflate')
    const { ARCHIVE_FORMAT, INDEX_NAME } = await import('../../src/backup/archive')
    const dir = 'projects/p1'
    const meta = {
      format: ARCHIVE_FORMAT, id: 'p1', name: 'Crafted', description: '', compiler: 'pdflatex', imageName: null, spellCheckLanguage: 'en_US',
      png2pdf: false, referenceFormat: null, rootDocPath: null, mainBibliographyDocPath: null, created: 0, lastUpdated: 0, archived: false,
      trashed: false, tags: [], labels: [], historyFiles: [],
      entities: [{ type: 'file', path: 'secret.pdf', zip: `${dir}/files/secret.pdf`, hash, size: bytes.length }],
    }
    const index = { format: ARCHIVE_FORMAT, version: 1, createdAt: 0, app: 'Cloudleaf', includesHistory: false, projects: [{ id: 'p1', name: 'Crafted', dir }] }
    const zip = zipSync({
      [INDEX_NAME]: strToU8(JSON.stringify(index)),
      [`${dir}/project.json`]: strToU8(JSON.stringify(meta)),
      [`${dir}/files/secret.pdf`]: [bytes, { level: 6 }],
    })
    const key = `backup-staging/${uid}/in/crafted-${crypto.randomUUID()}.zip`
    await env.BLOBS.put(key, zip)
    return key
  }

  async function runImport(key: string) {
    const { ZipReader } = await import('../../src/backup/zip-reader')
    const { importArchive } = await import('../../src/backup/restore')
    const zip = await ZipReader.open(testEnv.BLOBS, key)
    const owner = { id: uid, email: 'x@example.com', firstName: 'X', lastName: 'Y' }
    return importArchive(testEnv, owner, zip, { done: [], current: null }, { keepNames: true, now: Date.now() }, async () => {}, () => false)
  }

  it('refuses an entry whose bytes do not match a declared hash that already exists in R2 (no project_blobs row)', async () => {
    const { gitBlobHash } = await import('../../src/lib/hash')
    const { R2Keys } = await import('../../src/contracts')
    const victim = binary(99, 12_345)
    const victimHash = await gitBlobHash(victim)
    await env.BLOBS.put(R2Keys.blob(victimHash), victim)
    const key = await craftedZip(victimHash, binary(5, 12_345))
    await expect(runImport(key)).rejects.toThrow(/does not match its recorded hash/)
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM project_blobs WHERE hash = ?').bind(victimHash).first<{ n: number }>())!.n).toBe(0)
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM entities WHERE type = 'file' AND hash = ?").bind(victimHash).first<{ n: number }>())!.n).toBe(0)
    // the victim's blob is untouched
    expect(new Uint8Array(await (await env.BLOBS.get(R2Keys.blob(victimHash)))!.arrayBuffer())).toEqual(victim)
  })

  it('refuses mismatched bytes for a missing blob without writing anything under the blob key', async () => {
    const { gitBlobHash } = await import('../../src/lib/hash')
    const { R2Keys } = await import('../../src/contracts')
    const claimed = await gitBlobHash(binary(123, 777))
    await env.BLOBS.delete(R2Keys.blob(claimed))
    const key = await craftedZip(claimed, binary(124, 777))
    await expect(runImport(key)).rejects.toThrow(/does not match its recorded hash/)
    expect(await env.BLOBS.head(R2Keys.blob(claimed))).toBeNull()
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM project_blobs WHERE hash = ?').bind(claimed).first<{ n: number }>())!.n).toBe(0)
  })

  it('accepts matching bytes for an existing blob and records the verified length', async () => {
    const { gitBlobHash } = await import('../../src/lib/hash')
    const { R2Keys } = await import('../../src/contracts')
    const bytes = binary(77, 4_321)
    const h = await gitBlobHash(bytes)
    await env.BLOBS.put(R2Keys.blob(h), bytes)
    const key = await craftedZip(h, bytes)
    expect(await runImport(key)).toBe('done')
    const row = await env.DB.prepare('SELECT byte_length FROM project_blobs WHERE hash = ?').bind(h).first<{ byte_length: number }>()
    expect(row?.byte_length).toBe(bytes.length)
  })
})
