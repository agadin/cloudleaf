import { env } from 'cloudflare:test'
import { Hono } from 'hono'
import { unzipSync, strFromU8 } from 'fflate'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MockProjectDOs } from '../api/helpers'
import type { AppEnv, Env } from '../../src/contracts'
import { R2Keys } from '../../src/contracts'
import { authMiddleware, apiApp, csrfTokenFor, setRootDispatcher } from '../../src/api'
import { setProjectDOFactory } from '../../src/api/do'
import { invalidateUserCache } from '../../src/api/auth'
import { setManifestForTesting } from '../../src/pages'
import { setTemplateDeps, templatesApp } from '../../src/templates/routes'
import { markdownToHtml, markdownToLinksOnly } from '../../src/templates/markdown'
import { SEED_TEMPLATES } from '../../src/templates/seed'

// Same composition as worker/src/index.ts (templatesApp before apiApp).
const app = new Hono<AppEnv>()
app.use('*', authMiddleware)
app.route('/', templatesApp)
app.route('/', apiApp)
setRootDispatcher((req, e, ctx) => Promise.resolve(app.fetch(req, e, ctx)))

const ep = (name: string) => ({ assets: { js: [`/js/${name}.js`], css: [] } })
setManifestForTesting({
  entrypoints: {
    marketing: ep('marketing'),
    'modules/template-gallery/pages/template-gallery': ep('template-gallery'),
    'modules/template-gallery/pages/template': ep('template'),
  },
  'main-style.css': '/stylesheets/main-style.css',
  'en-json.js': '/js/en-json.js',
})

const [ARTICLE, REPORT, BEAMER] = SEED_TEMPLATES.map(t => t.id)
const PDF = new TextEncoder().encode('%PDF-1.4\n% fake test pdf\n%%EOF\n')

// ASSETS stand-in: only the Journal Article's bundled seed PDF exists.
const assetRequests: string[] = []
const ASSETS = {
  fetch: async (r: Request) => {
    const path = new URL(r.url).pathname
    assetRequests.push(path)
    return path === `/seed-templates/${ARTICLE}.pdf` ? new Response(PDF) : new Response('not found', { status: 404 })
  },
} as unknown as Fetcher
const testEnv = { ...env, ASSETS } as unknown as Env
let csrf = ''
const dos = new MockProjectDOs()
const compiler = {
  last: undefined as { buildId: string; files: string[] } | undefined,
  live: new Map<string, Uint8Array>(),
}

async function req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return reqAs({ env: testEnv, csrf }, method, path, body, headers)
}
interface Session {
  env: Env
  csrf: string
  id?: string
}
async function reqAs(who: Session, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit = { method, headers: { ...headers } }
  if (method !== 'GET' && method !== 'HEAD') (init.headers as Record<string, string>)['X-Csrf-Token'] ??= who.csrf
  if (body instanceof URLSearchParams) {
    init.body = body
    ;(init.headers as Record<string, string>)['Content-Type'] = 'application/x-www-form-urlencoded'
  } else if (body !== undefined) {
    init.body = JSON.stringify(body)
    ;(init.headers as Record<string, string>)['Content-Type'] = 'application/json'
  }
  return app.request(path, init, who.env)
}
/** Signs in another user (DEV_USER_EMAIL); `extra` env overrides may reference the new user's id. */
async function sessionFor(email: string, extra: (id: string) => Partial<Env> = () => ({})): Promise<Session> {
  const e = { ...testEnv, DEV_USER_EMAIL: email } as Env
  expect((await app.request('/user/features', {}, e)).status).toBe(200)
  const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: string }>()
  return { env: { ...e, ...extra(row!.id) } as Env, csrf: await csrfTokenFor(e, row!.id), id: row!.id }
}
async function json<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await req(method, path, body)
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`)
  return (await res.json()) as T
}
const metaContent = (html: string, name: string) => {
  const m = new RegExp(`<meta name="${name}"[^>]*content="([^"]*)"`).exec(html)
  return m ? m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : undefined
}

beforeAll(async () => {
  setProjectDOFactory(dos.factory)
  invalidateUserCache()
  const res = await app.request('/user/features', {}, testEnv)
  expect(res.status).toBe(200)
  const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind('dev@example.com').first<{ id: string }>()
  csrf = await csrfTokenFor(testEnv, row!.id)
})

beforeEach(() => {
  compiler.last = undefined
  compiler.live.clear()
  setTemplateDeps({
    compiler: () => ({
      lastBuild: async () => compiler.last,
      fetch: async (r: Request) => {
        const bytes = compiler.live.get(((u) => u.pathname + (u.searchParams.has('file') ? '/' + u.searchParams.get('file') : ''))(new URL(r.url)))
        return bytes ? new Response(bytes) : new Response('nope', { status: 404 })
      },
    }),
  })
})

async function newProject(name: string) {
  const { project_id } = await json<{ project_id: string }>('POST', '/project/new', { projectName: name })
  return project_id
}

describe('markdown', () => {
  it('renders the reachText subset and escapes HTML', () => {
    expect(markdownToHtml('# Title\n\nSome **bold** and *em* with `code` and [a link](https://x.org/?a=1&b=2).')).toBe(
      '<h1>Title</h1>\n<p>Some <strong>bold</strong> and <em>em</em> with <code>code</code> and <a href="https://x.org/?a=1&amp;b=2">a link</a>.</p>',
    )
    expect(markdownToHtml('- one\n- two\n\n1. a\n2. b')).toBe('<ul><li>one</li><li>two</li></ul>\n<ol><li>a</li><li>b</li></ol>')
    expect(markdownToHtml('<script>alert(1)</script> [x](javascript:void)')).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt; x</p>')
    expect(markdownToHtml('> quoted')).toBe('<blockquote><p>quoted</p></blockquote>')
  })
  it('author field keeps only links', () => {
    expect(markdownToLinksOnly('**Ada** [site](https://ada.org)')).toBe('Ada <a href="https://ada.org">site</a>')
  })
})

describe('gallery listing + pages', () => {
  it('lists the three built-in templates', async () => {
    const all = await json('GET', '/api/templates?by=name&order=asc&category=all')
    expect(all.totalSize).toBe(3)
    expect(all.templates.map((t: any) => t.name)).toEqual(['Beamer Presentation', 'Journal Article', 'Technical Report'])
    expect(all.templates[0]).toMatchObject({ id: BEAMER, version: '1', author: 'Cloudleaf' })
    expect(all.templates[0].description).not.toContain('<p>')
    const pres = await json('GET', '/api/templates?by=lastUpdated&order=desc&category=presentation')
    expect(pres.templates.map((t: any) => t.id)).toEqual([BEAMER])
    expect((await req('GET', '/api/templates?by=evil')).status).toBe(400)
  })

  it('looks up one template by name or id', async () => {
    const t = await json('GET', `/api/template?key=name&val=${encodeURIComponent('Technical Report')}`)
    expect(t).toMatchObject({ id: REPORT, mainFile: 'main.tex', compiler: 'pdflatex', category: '/templates/report', license: 'cc_by_4.0' })
    expect(await json('GET', `/api/template?key=_id&val=${ARTICLE}`)).toMatchObject({ name: 'Journal Article' })
    expect(await json('GET', '/api/template?key=name&val=nope')).toBeNull()
  })

  it('renders gallery and template pages', async () => {
    const landing = await (await req('GET', '/templates')).text()
    expect(landing).toContain('id="template-gallery-root"')
    expect(landing).not.toContain('name="ol-templateCategory" content')
    const links = JSON.parse(metaContent(landing, 'ol-ExposedSettings')!).templateLinks
    expect(links.find((l: any) => l.url === '/templates/presentation')).toBeTruthy()

    const tagged = await (await req('GET', '/templates/report')).text()
    expect(metaContent(tagged, 'ol-templateCategory')).toBe('report')
    expect(tagged).toContain('<meta name="og:title" content="LaTeX Templates — Report">')
    expect(metaContent(await (await req('GET', '/templates/unknown')).text(), 'ol-templateCategory')).toBeUndefined()

    const page = await (await req('GET', `/template/${BEAMER}`)).text()
    expect(page).toContain('id="template-root"')
    expect(JSON.parse(metaContent(page, 'ol-template')!)).toMatchObject({ id: BEAMER, version: '1', name: 'Beamer Presentation' })
    expect((await req('GET', '/template/000000000000000000000000')).status).toBe(404)
  })

  it('serves built-in PDFs from the bundled assets (copied to R2 once)', async () => {
    expect((await req('GET', `/template/${ARTICLE}/preview?version=1&style=bogus`)).status).toBe(404)
    const res = await req('GET', `/template/${ARTICLE}/preview?version=1&style=thumbnail`)
    expect(res.status).toBe(200)
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF)
    expect(await env.BLOBS.head(R2Keys.template(ARTICLE, 1, 'pdf'))).not.toBeNull()
    const n = assetRequests.length
    expect((await req('GET', `/template/${ARTICLE}/preview?version=1`)).status).toBe(200)
    expect(assetRequests.length).toBe(n) // second hit served from R2
    expect((await req('GET', `/template/${BEAMER}/preview?version=1`)).status).toBe(404) // asset missing
    expect((await req('GET', `/template/${ARTICLE}/preview?version=2`)).status).toBe(404)
  })
})

describe('open as template', () => {
  it('renders a confirmation form that needs an explicit click (no auto-submit)', async () => {
    const res = await req('GET', `/project/new/template/${REPORT}?id=1&templateName=My+Report&latexEngine=pdflatex&mainFile=main.tex&language=en`)
    expect(res.status).toBe(200)
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    const html = await res.text()
    expect(html).toContain('action="/project/new/template"')
    expect(html).toContain(`name="_csrf" value="${csrf}"`)
    expect(html).toContain(`name="templateId" value="${REPORT}"`)
    expect(html).toMatch(/<input[^>]*type="text" name="templateName"[^>]*value="My Report"/)
    expect(html).toContain('<button type="submit" class="btn btn-primary">Create project</button>')
    expect(html).not.toContain('<noscript>')
    expect(html).not.toMatch(/\.submit\(\)|requestSubmit|<script>(?!\s*<\/script>)[^<]/)
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/) // only external bundle scripts, no inline JS
    expect((await req('GET', '/project/new/template/000000000000000000000000?id=1')).status).toBe(404)
  })

  it('refuses cross-site posts (Sec-Fetch-Site / Origin) even with a valid _csrf', async () => {
    const post = (headers: Record<string, string>) =>
      app.request(
        '/project/new/template',
        {
          method: 'POST',
          body: new URLSearchParams({ _csrf: csrf, templateId: BEAMER, templateName: 'Planted', compiler: 'xetex' }),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
        },
        testEnv,
      )
    const before = (await env.DB.prepare("SELECT COUNT(*) AS n FROM projects WHERE name = 'Planted'").first<{ n: number }>())!.n
    expect((await post({ 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
    expect((await post({ 'Sec-Fetch-Site': 'same-site' })).status).toBe(403)
    expect((await post({ Origin: 'https://evil.example' })).status).toBe(403)
    expect((await post({ Origin: 'null' })).status).toBe(403)
    expect((await post({ 'Sec-Fetch-Site': 'same-origin', Origin: 'https://evil.example' })).status).toBe(403)
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM projects WHERE name = 'Planted'").first<{ n: number }>())!.n).toBe(before)
    // same-origin browser posts and direct navigations still work
    expect((await post({ 'Sec-Fetch-Site': 'same-origin', Origin: 'http://localhost' })).status).toBe(303)
    expect((await post({ 'Sec-Fetch-Site': 'none' })).status).toBe(303)
  })

  it('creates a project from a built-in template (form post with _csrf)', async () => {
    const form = new URLSearchParams({
      _csrf: csrf,
      templateId: REPORT,
      templateVersionId: '1',
      templateName: 'My Report',
      compiler: 'xetex',
      mainFile: 'main.tex',
      language: 'en_GB',
    })
    const res = await app.request('/project/new/template', { method: 'POST', body: form, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, testEnv)
    expect(res.status).toBe(303)
    const projectId = /^\/project\/([0-9a-f]{24})$/.exec(res.headers.get('location') ?? '')?.[1]
    expect(projectId).toBeTruthy()
    const p = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<any>()
    expect(p).toMatchObject({ name: 'My Report', compiler: 'xelatex', spell_check_language: 'en_GB' })
    const ents = await env.DB.prepare('SELECT id, name, type FROM entities WHERE project_id = ?').bind(projectId).all<any>()
    const names = ents.results.map((e: any) => e.name).sort()
    expect(names).toEqual(expect.arrayContaining(['main.tex', 'references.bib', 'chapters', 'introduction.tex', 'method.tex', 'results.tex']))
    const main = ents.results.find((e: any) => e.name === 'main.tex')
    expect(p.root_doc_id).toBe(main.id)
    const created = dos.calls.filter(c => c.projectId === projectId && c.method === 'createDoc')
    expect(created.length).toBe(5)
    // seed zip was materialised in R2
    expect(await env.BLOBS.head(R2Keys.template(REPORT, 1, 'zip'))).not.toBeNull()
  })

  it('JSON variant returns the redirect', async () => {
    const r = await json('POST', '/project/new/template', { templateId: BEAMER, templateVersionId: '1', templateName: 'Talk' })
    expect(r.redir).toBe(`/project/${r.project_id}`)
    const main = await env.DB.prepare("SELECT id FROM entities WHERE project_id = ? AND name = 'main.tex'").bind(r.project_id).first<any>()
    const doc = dos.docs.get(r.project_id)!.get(main.id)!
    expect(doc.lines.join('\n')).toContain('\\documentclass[aspectratio=169]{beamer}')
  })

  it('rejects missing templates and missing CSRF', async () => {
    expect((await req('POST', '/project/new/template', { templateId: '000000000000000000000000' })).status).toBe(404)
    const res = await app.request('/project/new/template', { method: 'POST', body: new URLSearchParams({ templateId: BEAMER }), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, testEnv)
    expect(res.status).toBe(403)
  })
})

describe('publish project as template', () => {
  it('publishes zip + PDF of the given build, serves the PDF with Range support', async () => {
    const pid = await newProject('Thesis draft')
    await env.BLOBS.put(R2Keys.compileOutput(pid, 'build-1', 'output.pdf'), PDF)
    const r = await json('POST', `/template/new/${pid}`, {
      name: 'My Thesis',
      category: '/templates/thesis',
      license: 'lppl_1.3c',
      authorMD: '[Ada](https://ada.example)',
      descriptionMD: 'A **thesis** template <b>x</b>',
      build: 'build-1',
      override: false,
    })
    expect(r.template_id).toMatch(/^[0-9a-f]{24}$/)
    expect(r.hasPdf).toBe(true)
    const id = r.template_id
    const t = await json('GET', `/api/template?key=_id&val=${id}`)
    expect(t).toMatchObject({
      name: 'My Thesis',
      version: '1',
      category: '/templates/thesis',
      mainFile: 'main.tex',
      author: '<a href="https://ada.example">Ada</a>',
      description: '<p>A <strong>thesis</strong> template &lt;b&gt;x&lt;/b&gt;</p>',
    })
    const zip = unzipSync(new Uint8Array(await (await env.BLOBS.get(R2Keys.template(id, 1, 'zip')))!.arrayBuffer()))
    expect(Object.keys(zip)).toContain('main.tex')
    expect(strFromU8(zip['main.tex'])).toContain('\\documentclass')

    const pdf = await req('GET', `/template/${id}/preview?version=1`)
    expect(pdf.status).toBe(200)
    expect(pdf.headers.get('content-type')).toBe('application/pdf')
    expect(new Uint8Array(await pdf.arrayBuffer())).toEqual(PDF)
    const part = await req('GET', `/template/${id}/preview?version=1&style=thumbnail`, undefined, { Range: 'bytes=0-3' })
    expect(part.status).toBe(206)
    expect(new TextDecoder().decode(await part.arrayBuffer())).toBe('%PDF')

    // same title again → conflict, then override → version 2, v1 assets removed
    const conflict = await req('POST', `/template/new/${pid}`, { name: 'My Thesis' })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ canOverride: true })
    compiler.last = { buildId: 'build-2', files: ['output.pdf', 'output.log'] }
    compiler.live.set(`/output/${pid}/build-2/output.pdf`, PDF)
    const r2 = await json('POST', `/template/new/${pid}`, { name: 'My Thesis', override: true })
    expect(r2.template_id).toBe(id)
    expect(r2.hasPdf).toBe(true) // fetched from the (mock) live container
    expect((await json('GET', `/api/template?key=_id&val=${id}`)).version).toBe('2')
    expect(await env.BLOBS.head(R2Keys.template(id, 1, 'zip'))).toBeNull()
    expect(await env.BLOBS.head(R2Keys.template(id, 1, 'pdf'))).toBeNull()
    expect(await env.BLOBS.head(R2Keys.template(id, 2, 'pdf'))).not.toBeNull()

    // and it can be opened again
    const opened = await json('POST', '/project/new/template', { templateId: id, templateVersionId: '2', templateName: 'From my thesis' })
    expect(opened.project_id).toMatch(/^[0-9a-f]{24}$/)
  })

  it('publishes without a PDF when the project was never compiled', async () => {
    const pid = await newProject('No pdf')
    const r = await json('POST', `/template/new/${pid}`, { name: 'No PDF template' })
    expect(r.hasPdf).toBe(false)
    expect((await req('GET', `/template/${r.template_id}/preview?version=1`)).status).toBe(404)
  })

  it('validates input and access', async () => {
    const pid = await newProject('Validation')
    expect((await req('POST', `/template/new/${pid}`, { name: '   ' })).status).toBe(400)
    expect((await req('POST', `/template/new/${pid}`, { name: 'x'.repeat(151) })).status).toBe(400)
    expect((await req('POST', '/template/new/000000000000000000000000', { name: 'Ghost' })).status).toBe(404)
  })
})

describe('edit + delete', () => {
  it('edits metadata, rejects duplicate titles', async () => {
    const pid = await newProject('Edit me')
    const { template_id: id } = await json('POST', `/template/new/${pid}`, { name: 'Editable' })
    expect((await req('POST', `/template/${id}/edit`, { name: 'Journal Article' })).status).toBe(409)
    const u = await json('POST', `/template/${id}/edit`, { name: 'Edited', descriptionMD: '- a\n- b', language: 'de' })
    expect(u).toMatchObject({ name: 'Edited', description: '<ul><li>a</li><li>b</li></ul>', language: 'de' })
    expect(typeof u.lastUpdated).toBe('string')
    expect(await json('GET', `/api/template?key=_id&val=${id}`)).toMatchObject({ name: 'Edited', descriptionMD: '- a\n- b', language: 'de' })
  })

  it('deletes a template and its assets', async () => {
    const pid = await newProject('Delete me')
    await env.BLOBS.put(R2Keys.compileOutput(pid, 'b', 'output.pdf'), PDF)
    const { template_id: id } = await json('POST', `/template/new/${pid}`, { name: 'Doomed', build: 'b' })
    expect(await env.BLOBS.head(R2Keys.template(id, 1, 'pdf'))).not.toBeNull()
    const res = await req('DELETE', `/template/${id}/delete`, { version: '1' })
    expect(res.status).toBe(200)
    expect(await json('GET', `/api/template?key=_id&val=${id}`)).toBeNull()
    expect(await env.BLOBS.head(R2Keys.template(id, 1, 'zip'))).toBeNull()
    expect(await env.BLOBS.head(R2Keys.template(id, 1, 'pdf'))).toBeNull()
    expect((await req('DELETE', `/template/${id}/delete`, {})).status).toBe(404)
  })
})

describe('template ownership', () => {
  let other: Session
  let mine: string
  beforeAll(async () => {
    other = await sessionFor('other@example.com')
    const pid = await newProject('Owned')
    mine = (await json<{ template_id: string }>('POST', `/template/new/${pid}`, { name: 'Owned template' })).template_id
  })

  it("another user cannot edit or delete someone else's template", async () => {
    const edit = await reqAs(other, 'POST', `/template/${mine}/edit`, { name: 'Hijacked', descriptionMD: 'pwned' })
    expect(edit.status).toBe(403)
    const del = await reqAs(other, 'DELETE', `/template/${mine}/delete`, {})
    expect(del.status).toBe(403)
    expect(await json('GET', `/api/template?key=_id&val=${mine}`)).toMatchObject({ name: 'Owned template', version: '1' })
    expect(await env.BLOBS.head(R2Keys.template(mine, 1, 'zip'))).not.toBeNull()
    // the owner still can
    expect(await json('POST', `/template/${mine}/edit`, { descriptionMD: 'mine' })).toMatchObject({ descriptionMD: 'mine' })
  })

  it('built-in templates are not editable/deletable by ordinary users', async () => {
    expect((await req('POST', `/template/${ARTICLE}/edit`, { name: 'Defaced' })).status).toBe(403)
    expect((await req('DELETE', `/template/${ARTICLE}/delete`, {})).status).toBe(403)
    expect((await reqAs(other, 'DELETE', `/template/${ARTICLE}/delete`, {})).status).toBe(403)
    expect(await json('GET', `/api/template?key=_id&val=${ARTICLE}`)).toMatchObject({ name: 'Journal Article' })
  })

  it("publish refuses to overwrite someone else's template, with or without override", async () => {
    const { project_id: otherPid } = (await (await reqAs(other, 'POST', '/project/new', { projectName: 'Other proj' })).json()) as { project_id: string }
    const conflict = await reqAs(other, 'POST', `/template/new/${otherPid}`, { name: 'Owned template' })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ canOverride: false })
    const forced = await reqAs(other, 'POST', `/template/new/${otherPid}`, { name: 'Owned template', override: true })
    expect(forced.status).toBe(409)
    expect(await forced.json()).toMatchObject({ canOverride: false })
    // built-ins too
    const builtin = await reqAs(other, 'POST', `/template/new/${otherPid}`, { name: 'Journal Article', override: true })
    expect(builtin.status).toBe(409)
    expect(await builtin.json()).toMatchObject({ canOverride: false })
    expect((await json('GET', `/api/template?key=_id&val=${mine}`)).version).toBe('1')
    expect((await json('GET', `/api/template?key=_id&val=${ARTICLE}`)).version).toBe('1')
    // the owner can still override their own
    const pid = await newProject('Owner republish')
    const r = await json('POST', `/template/new/${pid}`, { name: 'Owned template', override: true })
    expect(r.template_id).toBe(mine)
    expect((await json('GET', `/api/template?key=_id&val=${mine}`)).version).toBe('2')
  })

  it('the configured templates admin may manage any template, including built-ins', async () => {
    const admin = await sessionFor('admin@example.com', id => ({ TEMPLATES_ADMIN_ID: id }))
    const page = await (await reqAs(admin, 'GET', `/template/${BEAMER}`)).text()
    expect(page).toContain('<meta name="ol-userIsTemplatesManager" data-type="boolean" content>')
    const plain = await (await req('GET', `/template/${BEAMER}`)).text()
    expect(plain).toContain('<meta name="ol-userIsTemplatesManager" data-type="boolean">')
    const u = await reqAs(admin, 'POST', `/template/${BEAMER}/edit`, { descriptionMD: 'admin edit' })
    expect(u.status).toBe(200)
    expect((await reqAs(admin, 'DELETE', `/template/${mine}/delete`, {})).status).toBe(200)
    expect(await json('GET', `/api/template?key=_id&val=${mine}`)).toBeNull()
  })

  it('the owner can delete their own template', async () => {
    const pid = await newProject('Delete own')
    const { template_id: id } = await json('POST', `/template/new/${pid}`, { name: 'Short lived' })
    expect((await reqAs(other, 'DELETE', `/template/${id}/delete`, {})).status).toBe(403)
    expect((await req('DELETE', `/template/${id}/delete`, {})).status).toBe(200)
  })
})
