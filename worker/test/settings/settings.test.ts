import { env } from 'cloudflare:test'
import { Hono } from 'hono'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AppEnv, Env, ProjectEntity } from '../../src/contracts'
import { R2Keys } from '../../src/contracts'
import { setManifestForTesting } from '../../src/pages'
import { compileApp, setCompileDeps, type CompilerStub } from '../../src/compiler/routes'
import type { ClsiCompileRequest } from '../../src/compiler/clsi'
import type { CompileOptions, CompileResult } from '../../src/compiler/core'
import { CompilerCore } from '../../src/compiler/core'
import { CL_DEFAULTS, compileBucket, compilePrefsFor, getCloudleafSettings, validatePatch } from '../../src/api/routes/cloudleaf-settings'
import { FakeContainer, MemBucket, MemStorage } from '../compiler/mocks'
import { setup, testApp } from '../api/helpers'

const entrypoints = new Proxy({}, { get: (_t, name) => ({ assets: { js: [`/js/${String(name)}.js`], css: [`/stylesheets/${String(name)}.css`] } }) })

const metaContent = (html: string, name: string) => {
  const m = new RegExp(`<meta name="${name}"[^>]*content="([^"]*)"`).exec(html)
  if (!m) return undefined
  return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'))
}

async function userId(): Promise<string> {
  const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind('dev@example.com').first<{ id: string }>()
  return row!.id
}

beforeEach(async () => {
  await env.DB.exec('DELETE FROM cloudleaf_settings; DELETE FROM cloudleaf_storage_cache; DELETE FROM compile_usage;')
  setManifestForTesting({ entrypoints } as never)
})

describe('settings API', () => {
  it('returns defaults, deployment info and the AI models', async () => {
    const s = setup()
    const body = await s.json('GET', '/api/cloudleaf/settings')
    expect(body.settings).toEqual(CL_DEFAULTS)
    expect(body.spellCheckLanguage).toBe('en_US')
    expect(body.info).toMatchObject({
      texLiveImage: 'TeX Live 2025',
      compilerIdleDefaultMs: 300000,
      models: { inline: '@cf/test/inline', smart: '@cf/test/smart' },
      aiGateway: false,
      signOutUrl: '/cdn-cgi/access/logout',
    })
  })

  it('persists a valid partial update and stores only non-default keys', async () => {
    const s = setup()
    const r = await s.json('POST', '/api/cloudleaf/settings', { aiInlineMode: 'everywhere', compileTimeoutS: '120', containerIdleMs: 600000 })
    expect(r.settings).toMatchObject({ aiInlineMode: 'everywhere', compileTimeoutS: 120, containerIdleMs: 600000, defaultCompiler: 'pdflatex' })
    expect((await s.json('GET', '/api/cloudleaf/settings')).settings.aiInlineMode).toBe('everywhere')
    const row = await env.DB.prepare('SELECT settings_json FROM cloudleaf_settings WHERE user_id = ?').bind(await userId()).first<{ settings_json: string }>()
    expect(JSON.parse(row!.settings_json)).toEqual({ aiInlineMode: 'everywhere', compileTimeoutS: 120, containerIdleMs: 600000 })
    // back to default → key dropped; null idle = deployment default
    await s.json('POST', '/api/cloudleaf/settings', { aiInlineMode: 'code-math', containerIdleMs: null })
    const row2 = await env.DB.prepare('SELECT settings_json FROM cloudleaf_settings WHERE user_id = ?').bind(await userId()).first<{ settings_json: string }>()
    expect(JSON.parse(row2!.settings_json)).toEqual({ compileTimeoutS: 120 })
  })

  it('rejects invalid values and unknown keys without saving anything', async () => {
    const s = setup()
    const res = await s.req('POST', '/api/cloudleaf/settings', { aiInlineMode: 'always', compileTimeoutS: 5, bogus: 1, draftDefault: true })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { invalid: string[] }
    expect(body.invalid.sort()).toEqual(['aiInlineMode', 'bogus', 'compileTimeoutS'])
    expect((await s.json('GET', '/api/cloudleaf/settings')).settings.draftDefault).toBe(false)
    expect(() => validatePatch({ defaultFolderId: '../x' })).toThrow()
    expect(validatePatch({ defaultFolderId: '' })).toEqual({ defaultFolderId: null })
    expect(validatePatch({ containerIdleMs: 30_000 + 30_000 })).toEqual({ containerIdleMs: 60_000 })
  })

  it('requires the CSRF token for updates', async () => {
    const s = setup()
    await s.token()
    const res = await testApp.request(
      '/api/cloudleaf/settings',
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Csrf-Token': 'nope' }, body: JSON.stringify({ draftDefault: true }) },
      s.env,
    )
    expect(res.status).toBe(403)
    expect((await s.json('GET', '/api/cloudleaf/settings')).settings.draftDefault).toBe(false)
  })

  it('getCloudleafSettings tolerates a missing database and ignores corrupt stored values', async () => {
    expect(await getCloudleafSettings(undefined, 'x')).toEqual(CL_DEFAULTS)
    await env.DB.prepare('INSERT INTO cloudleaf_settings (user_id, settings_json, updated_at) VALUES (?, ?, 0)')
      .bind('u1', JSON.stringify({ compileTimeoutS: 99999, draftDefault: true, aiInlineMode: 'off' }))
      .run()
    expect(await getCloudleafSettings(env.DB, 'u1')).toEqual({ ...CL_DEFAULTS, draftDefault: true, aiInlineMode: 'off' })
  })
})

describe('pages', () => {
  it('serves /settings with the payload meta and redirects /user/settings', async () => {
    const s = setup()
    await s.json('POST', '/api/cloudleaf/settings', { defaultCompiler: 'xelatex' })
    const res = await s.req('GET', '/settings')
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('/js/pages/cloudleaf-settings.js')
    expect(html).toContain('id="cloudleaf-settings-root"')
    expect(html).toContain(await s.token())
    expect(metaContent(html, 'ol-cloudleafSettings').settings.defaultCompiler).toBe('xelatex')
    expect(metaContent(html, 'ol-userSettings')).toHaveProperty('overallTheme')
    expect(Array.isArray(metaContent(html, 'ol-languages'))).toBe(true)
    expect(Array.isArray(metaContent(html, 'ol-editorThemes'))).toBe(true)
    const old = await s.req('GET', '/user/settings')
    expect(old.status).toBe(302)
    expect(old.headers.get('location')).toBe('/settings')
  })

  it('new projects use the default compiler; the editor gets the compile defaults', async () => {
    const s = setup()
    await s.json('POST', '/api/cloudleaf/settings', { defaultCompiler: 'lualatex', draftDefault: true, compileTimeoutS: 60 })
    const { project_id: id } = await s.json('POST', '/project/new', { projectName: 'Settings default compiler' })
    const p = await env.DB.prepare('SELECT compiler FROM projects WHERE id = ?').bind(id).first<{ compiler: string }>()
    expect(p!.compiler).toBe('lualatex')
    const html = await (await s.req('GET', `/project/${id}`)).text()
    expect(metaContent(html, 'ol-cloudleafCompileDefaults')).toEqual({ draft: true, stopOnFirstError: false })
    expect(metaContent(html, 'ol-compileSettings')).toEqual({ compileTimeout: 60 })
    expect(html).toMatch(/<meta name="ol-defaultLatexCompiler" content="lualatex"/)
  })
})

// ---------------------------------------------------------------------------
// compile route: per-user timeout + container idle, usage accounting

const PID = '0123456789abcdef01234567'
const ROOT = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const MAIN = 'bbbbbbbbbbbbbbbbbbbbbbbb'
const entities: ProjectEntity[] = [
  { id: ROOT, type: 'folder', name: 'rootFolder', parentId: null, path: '', created: '2024-01-01T00:00:00.000Z' },
  { id: MAIN, type: 'doc', name: 'main.tex', parentId: ROOT, path: 'main.tex', created: '2024-01-01T00:00:00.000Z' },
]

class FakeStub implements CompilerStub {
  calls: { req: ClsiCompileRequest; opts?: CompileOptions }[] = []
  fresh = true
  async compile(_pid: string, req: ClsiCompileRequest, opts?: CompileOptions): Promise<CompileResult> {
    this.calls.push({ req, opts })
    const fresh = this.fresh
    this.fresh = false
    return {
      httpStatus: 200,
      meta: { fresh, syncType: 'full', retried: false, auxRestored: 0 },
      response: { status: 'success', outputFiles: [], compileGroup: 'standard', outputUrlPrefix: '', buildId: 'b' } as never,
    }
  }
  async stop() {}
  async cachedBuild() {
    return null
  }
  async clearCache() {}
  async lastBuild() {
    return undefined
  }
  async fetch() {
    return new Response(null, { status: 404 })
  }
}

describe('compile settings wiring', () => {
  it('applies the timeout and idle preference and records usage', async () => {
    const s = setup()
    await s.json('POST', '/api/cloudleaf/settings', { compileTimeoutS: 90, containerIdleMs: 900000 })
    const uid = await userId()
    const stub = new FakeStub()
    setCompileDeps({
      getProject: async () => ({ id: PID, name: 'P', compiler: 'pdflatex', rootDocId: MAIN }),
      listEntities: async () => entities,
      getAllDocs: async () => ({ [MAIN]: { lines: ['\\documentclass{article}'], version: 1 } }),
      compiler: () => stub,
    })
    try {
      const app = new Hono<AppEnv>()
      app.use('*', async (c, next) => {
        c.set('user', { id: uid, email: 'dev@example.com', firstName: '', lastName: '' })
        await next()
      })
      app.route('/', compileApp)
      for (let i = 0; i < 2; i++) {
        const r = await app.request(`/project/${PID}/compile`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }, env as Env)
        expect(r.status).toBe(200)
      }
      expect(stub.calls[0].req.compile.options.timeout).toBe(90)
      expect(stub.calls[0].opts).toEqual({ idleMs: 900000, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) })
    } finally {
      setCompileDeps()
    }
    const usage = await s.json('GET', '/api/cloudleaf/settings/usage')
    expect(usage.compile.today).toMatchObject({ compiles: 2, coldStarts: 1 })
    expect(usage.compile.today.awakeSeconds).toBeGreaterThanOrEqual(900)
    expect(usage.compile.today.usd).toBeGreaterThan(0)
    expect(usage.compile.thisMonth.compiles).toBe(2)
    expect(usage.idleMs).toBe(900000)
  })

  it('compilePrefsFor falls back to COMPILER_IDLE_MS', async () => {
    expect(await compilePrefsFor({ ...(env as Env), COMPILER_IDLE_MS: '120000' }, 'nobody')).toEqual({ timeoutS: 240, idleMs: 120000 })
    expect(await compilePrefsFor({ ...(env as Env), DB: undefined as never, COMPILER_IDLE_MS: '' }, 'x')).toEqual({ timeoutS: 240, idleMs: 300000 })
  })

  it('compileBucket estimates container cost from compile time + idle tails', () => {
    const b = compileBucket({ compiles: 3, compile_ms: 60_000, cold_starts: 1, idle_ms: 300_000 })
    expect(b).toMatchObject({ compiles: 3, compileSeconds: 60, coldStarts: 1, awakeSeconds: 360 })
    // 60 s × 2 vCPU × $0.00002 + 360 s × (3 GiB × $0.0000025 + 14 GB × $0.00000007)
    expect(b.usd).toBeCloseTo(60 * 2 * 0.00002 + 360 * (3 * 0.0000025 + 14 * 0.00000007), 6)
    expect(compileBucket({})).toMatchObject({ compiles: 0, usd: 0 })
  })

  it('CompilerCore applies a changed idle timeout to a running container', async () => {
    const container = new FakeContainer(async req => {
      const url = new URL(req.url)
      if (url.pathname.endsWith('/compile')) return Response.json({ compile: { status: 'failure' } })
      return new Response('nope', { status: 404 })
    })
    const core = new CompilerCore({
      container,
      bucket: new MemBucket() as unknown as R2Bucket,
      storage: new MemStorage(),
      idleMs: 300_000,
      publicOrigin: 'https://x',
      waitUntil: () => {},
      sleep: async () => {},
    })
    const req: ClsiCompileRequest = {
      compile: { rootResourcePath: 'main.tex', options: { compiler: 'pdflatex', timeout: 240, draft: false, stopOnFirstError: false, flags: [], syncType: 'full', syncState: 's' }, resources: [] },
    }
    await core.compile(PID, req, { idleMs: 600_000 })
    expect(container.idle).toBe(600_000) // fresh start uses the requested value
    await core.compile(PID, req, { idleMs: 120_000 })
    expect(container.idle).toBe(120_000) // already running: re-applied
    await core.compile(PID, req)
    expect(container.idle).toBe(120_000) // no preference: unchanged
  })
})

// ---------------------------------------------------------------------------
// storage + github links

describe('projects defaults', () => {
  it('files new projects into the default dashboard folder', async () => {
    const s = setup()
    const folder = await s.json('POST', '/api/cloudleaf/folders', { name: 'Papers' })
    await s.json('POST', '/api/cloudleaf/settings', { defaultFolderId: folder.id })
    const { project_id: pid } = await s.json('POST', '/project/new', { projectName: 'Filed project' })
    const { assignments } = await s.json('GET', '/api/cloudleaf/folders')
    expect(assignments[pid]).toBe(folder.id)
    // a deleted / foreign folder id is ignored
    await s.json('POST', '/api/cloudleaf/settings', { defaultFolderId: 'f'.repeat(24) })
    const { project_id: pid2 } = await s.json('POST', '/project/new', { projectName: 'Unfiled project' })
    expect((await s.json('GET', '/api/cloudleaf/folders')).assignments[pid2]).toBeUndefined()
    await s.json('POST', '/api/cloudleaf/settings', { defaultFolderId: null })
  })
})

describe('storage report', () => {
  it('sums R2 objects per user (blobs via project_blobs, project prefixes), caches, and recomputes on refresh', async () => {
    const s = setup()
    const { project_id: pid } = await s.json('POST', '/project/new', { projectName: 'Storage test', template: 'none' })
    const hash = 'ab'.repeat(20)
    await env.DB.prepare('INSERT OR IGNORE INTO project_blobs (project_id, hash, byte_length) VALUES (?, ?, 100)').bind(pid, hash).run()
    // clear the bucket for a deterministic total
    const listed = await env.BLOBS.list()
    await Promise.all(listed.objects.map(o => env.BLOBS.delete(o.key)))
    await env.BLOBS.put(R2Keys.blob(hash), new Uint8Array(100))
    await env.BLOBS.put(R2Keys.blob('cd'.repeat(20)), new Uint8Array(7)) // not referenced by the user's projects
    await env.BLOBS.put(R2Keys.compileOutput(pid, 'b1', 'output.pdf'), new Uint8Array(50))
    await env.BLOBS.put(R2Keys.historySnapshot(pid, 3), new Uint8Array(20))
    await env.BLOBS.put(R2Keys.compileOutput('f'.repeat(24), 'b', 'output.pdf'), new Uint8Array(9)) // someone else's project
    await env.BLOBS.put('backups/x.clbak', new Uint8Array(30))

    const r1 = await s.json('GET', '/api/cloudleaf/settings/storage')
    expect(r1.cached).toBe(false)
    expect(r1.totalBytes).toBe(100 + 50 + 20 + 30)
    const cat = Object.fromEntries(r1.categories.map((c: { key: string; bytes: number }) => [c.key, c.bytes]))
    expect(cat).toEqual({ blobs: 100, history: 20, output: 50, other: 30, unreferenced: 16 })
    expect(r1.projects[0]).toEqual({ id: pid, name: 'Storage test', bytes: 170 })
    expect(typeof r1.d1Bytes === 'number' || r1.d1Bytes === null).toBe(true)

    await env.BLOBS.put('backups/y.clbak', new Uint8Array(1000))
    const r2 = await s.json('GET', '/api/cloudleaf/settings/storage')
    expect(r2.cached).toBe(true)
    expect(r2.totalBytes).toBe(r1.totalBytes)
    const r3 = await s.json('GET', '/api/cloudleaf/settings/storage?refresh=1')
    expect(r3.cached).toBe(false)
    expect(r3.totalBytes).toBe(r1.totalBytes + 1000)
  })

  it('lists GitHub-linked projects', async () => {
    const s = setup()
    const { project_id: pid } = await s.json('POST', '/project/new', { projectName: 'Linked' })
    expect((await s.json('GET', '/api/cloudleaf/settings/github-links')).links.find((l: { projectId: string }) => l.projectId === pid)).toBeUndefined()
    await env.DB.prepare(
      `INSERT INTO gitsync_links (project_id, user_id, repo_full_name, branch, schedule, status, last_pushed_at, created_at, updated_at)
       VALUES (?, ?, 'me/paper', 'main', 'daily', 'ok', 1700000000000, 0, 0)`,
    )
      .bind(pid, await userId())
      .run()
    const { links } = await s.json('GET', '/api/cloudleaf/settings/github-links')
    expect(links.find((l: { projectId: string }) => l.projectId === pid)).toEqual({
      projectId: pid,
      projectName: 'Linked',
      repo: 'me/paper',
      branch: 'main',
      schedule: 'daily',
      status: 'ok',
      lastError: null,
      lastPushedAt: new Date(1700000000000).toISOString(),
    })
  })
})
