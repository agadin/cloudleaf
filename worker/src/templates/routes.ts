/**
 * Template gallery (CEP modules/template-gallery TemplateGalleryRouter.mjs + core TemplatesRouter.mjs).
 *
 *   GET    /templates[/:category]            gallery page
 *   GET    /template/:id                     template page
 *   GET    /template/:id/preview?version     stored PDF (thumbnails/previews are rendered client-side with pdf.js)
 *   POST   /template/:id/edit                edit metadata
 *   DELETE /template/:id/delete              delete
 *   GET    /api/templates?category&by&order  list JSON
 *   GET    /api/template?key&val             one template JSON (key: _id|id|name) or null
 *   POST   /template/new/:projectId          publish project as template (zip + latest PDF)
 *   GET    /project/new/template/:id         "Open template" confirmation page (explicit click POSTs below)
 *   POST   /project/new/template             create a project from the template zip (same-origin only)
 *
 * Every authenticated user may publish templates; editing, deleting and overwriting a template is
 * limited to its owner, or to the optional templates admin (env.TEMPLATES_ADMIN_ID). Built-in
 * templates (owner_id NULL) are admin-only.
 */
import { Hono } from 'hono'
import type { AppContext, AppEnv, Env, ObjectId } from '../contracts'
import { R2Keys } from '../contracts'
import { getCsrfToken } from '../api/auth'
import { buildUserSettings, getUserRow, iso } from '../api/db'
import { requireProject } from '../api/http'
import { ApiError, validateProjectName } from '../api/ops'
import { loadTree } from '../api/project-store'
import { buildProjectZip, createProjectFromZip } from '../api/projects-lib'
import { serveR2 } from '../compiler/routes'
import { newObjectId } from '../lib/ids'
import * as pages from '../pages'
import { TEMPLATE_LINKS } from '../pages/defaults'
import { escapeHtml, htmlResponse, meta, renderShell } from '../pages/html'
import { loadManifest } from '../pages/manifest'
import type { BasePageData } from '../pages/types'
import {
  type TemplateRow,
  TemplateInputError,
  deleteTemplateAssets,
  ensureSeedPdf,
  formatForPage,
  getTemplateById,
  getTemplateByName,
  getTemplateZip,
  listTemplates,
  renderHtmlFields,
  validateTemplateInput,
} from './store'

// ---------- dependencies (overridable in tests) ----------
interface CompilerLike {
  lastBuild(projectId: ObjectId): Promise<{ buildId: string; files: string[] } | undefined>
  fetch(req: Request): Promise<Response>
}
export interface TemplateDeps {
  compiler(env: Env): CompilerLike
}
const defaultDeps: TemplateDeps = {
  compiler: env => env.COMPILER_DO.getByName('compiler') as unknown as CompilerLike,
}
let deps: TemplateDeps = defaultDeps
/** Test hook (call with no argument to reset). */
export function setTemplateDeps(overrides?: Partial<TemplateDeps>) {
  deps = { ...defaultDeps, ...overrides }
}

const isId = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{24}$/.test(s)
const COMPILERS = ['pdflatex', 'latex', 'xelatex', 'lualatex']
/** ProjectHelper.compilerFromV1Engine + plain compiler names. */
function compilerOf(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const map: Record<string, string> = { pdftex: 'pdflatex', xetex: 'xelatex', luatex: 'lualatex', latex_dvipdf: 'latex' }
  const c = map[v] ?? v
  return COMPILERS.includes(c) ? c : null
}

async function baseData(c: AppContext): Promise<BasePageData> {
  const row = await getUserRow(c.env.DB, c.var.user.id)
  return {
    user: c.var.user,
    csrfToken: await getCsrfToken(c),
    userSettings: row ? (buildUserSettings(row) as BasePageData['userSettings']) : undefined,
    signUpDate: row ? iso(row.sign_up_date) ?? undefined : undefined,
  }
}

/** Optional templates admin: may manage every template, including built-ins. */
function isTemplatesAdmin(c: AppContext): boolean {
  const admin = (c.env.TEMPLATES_ADMIN_ID ?? '').trim()
  return !!admin && admin === c.var.user.id
}
/** Owner of the template, or the templates admin. Built-ins (owner_id NULL) are admin-only. */
function canManageTemplate(c: AppContext, t: Pick<TemplateRow, 'owner_id'>): boolean {
  return (t.owner_id != null && t.owner_id === c.var.user.id) || isTemplatesAdmin(c)
}
const forbidden = (c: AppContext) => c.json({ message: 'You do not have permission to manage this template.' }, 403)

/**
 * Cross-site request guard for state-changing form posts: reject when the browser says the request
 * came from another site (Sec-Fetch-Site) or from another origin (Origin). Absent headers pass
 * (non-browser clients; CSRF token is still required by the auth middleware).
 */
function isCrossSiteRequest(c: AppContext): boolean {
  const site = c.req.header('sec-fetch-site')
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return true
  const origin = c.req.header('origin')
  if (origin !== undefined && origin !== new URL(c.req.url).origin) return true
  return false
}

const notFoundPage = async (c: AppContext) =>
  pages.renderErrorPage(c, { status: 404, user: c.var.user, csrfToken: await getCsrfToken(c) })

/** Latest compiled PDF of a project: the given build (R2 copy, else the live container), else the last build. */
async function compiledPdf(env: Env, projectId: ObjectId, build: unknown): Promise<Uint8Array | null> {
  const builds: string[] = []
  if (typeof build === 'string' && /^[0-9a-zA-Z-]{1,64}$/.test(build)) builds.push(build)
  let compiler: CompilerLike | null = null
  try {
    compiler = deps.compiler(env)
    const last = await compiler.lastBuild(projectId)
    if (last?.files.includes('output.pdf') && !builds.includes(last.buildId)) builds.push(last.buildId)
  } catch {
    // no compiler binding/state: R2 only
  }
  for (const b of builds) {
    const obj = await env.BLOBS.get(R2Keys.compileOutput(projectId, b, 'output.pdf'))
    if (obj) return new Uint8Array(await obj.arrayBuffer())
    if (!compiler) continue
    try {
      const res = await compiler.fetch(new Request(`http://compiler/output/${encodeURIComponent(projectId)}/${encodeURIComponent(b)}?file=output.pdf`))
      if (res.ok) return new Uint8Array(await res.arrayBuffer())
      await res.body?.cancel()
    } catch {
      // container asleep / unavailable
    }
  }
  return null
}

export const templatesApp = new Hono<AppEnv>()

templatesApp.onError((err, c) => {
  if (err instanceof TemplateInputError) return c.json({ message: err.message }, 400)
  if (err instanceof ApiError) return err.body == null ? c.body(null, err.status as 400) : c.json(err.body as object, err.status as 400)
  console.error('templates error', c.req.method, c.req.path, err)
  return c.json({ message: 'Something went wrong. Please try again.' }, 500)
})

// ---------- pages ----------
async function galleryPage(c: AppContext) {
  const key = c.req.param('category')
  const link = key ? TEMPLATE_LINKS.find(l => l.url === `/templates/${key}`) : undefined
  return pages.renderTemplateGalleryPage(c, {
    ...(await baseData(c)),
    category: link ? key : undefined,
    title: link ? `LaTeX Templates — ${link.name}` : 'Templates',
  })
}
templatesApp.get('/templates', galleryPage)
templatesApp.get('/templates/:category', galleryPage)

templatesApp.get('/template/:id', async c => {
  const id = c.req.param('id')
  const t = isId(id) ? await getTemplateById(c.env.DB, id) : null
  if (!t) return notFoundPage(c)
  return pages.renderTemplatePage(c, { ...(await baseData(c)), template: formatForPage(t), isTemplatesManager: isTemplatesAdmin(c) })
})

// PDF of a template version. `style=thumbnail|preview` also returns the PDF: the patched gallery
// components render the first page with pdf.js (no ImageMagick on Workers).
templatesApp.get('/template/:id/preview', async c => {
  const id = c.req.param('id')
  const style = c.req.query('style')
  if (!isId(id) || (style && style !== 'thumbnail' && style !== 'preview')) return c.text('Not found', 404)
  const t = await getTemplateById(c.env.DB, id)
  if (!t) return c.text('Not found', 404)
  const v = Number(c.req.query('version') ?? t.version)
  if (!Number.isInteger(v) || v < 1) return c.text('Not found', 404)
  await ensureSeedPdf(c.env, t, v)
  const name = `${t.name.replace(/[^\p{L}\p{Nd} _-]/gu, '_')}.pdf`
  return serveR2(c.env, R2Keys.template(id, v, 'pdf'), c.req.raw, 'output.pdf', {
    'content-type': 'application/pdf',
    'content-disposition': `inline; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  })
})

// ---------- JSON API ----------
templatesApp.get('/api/templates', async c => {
  const q = c.req.query()
  return c.json(await listTemplates(c.env.DB, q.category ?? 'all', q.by || 'lastUpdated', q.order || 'desc'))
})

templatesApp.get('/api/template', async c => {
  const { key, val } = c.req.query()
  if (!key || !val) return c.json(null)
  let t: TemplateRow | null = null
  if (key === '_id' || key === 'id') t = isId(val) ? await getTemplateById(c.env.DB, val) : null
  else if (key === 'name') t = await getTemplateByName(c.env.DB, val)
  else return c.json({ message: 'invalid key' }, 400)
  return c.json(t ? formatForPage(t) : null)
})

templatesApp.post('/template/:id/edit', async c => {
  const id = c.req.param('id')
  const t = isId(id) ? await getTemplateById(c.env.DB, id) : null
  if (!t) return c.json({ message: 'Template not found' }, 404)
  if (!canManageTemplate(c, t)) return forbidden(c)
  const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>
  const allowed = ['name', 'license', 'category', 'language', 'authorMD', 'descriptionMD'] as const
  const updates: Record<string, string> = {}
  for (const k of allowed) if (typeof body[k] === 'string') updates[k] = body[k] as string
  validateTemplateInput(updates)
  if (updates.name !== undefined) {
    updates.name = updates.name.trim()
    if (!updates.name) return c.json({ message: 'Template title is required.' }, 400)
    const clash = await getTemplateByName(c.env.DB, updates.name, id)
    if (clash) {
      const whose = clash.owner_id === c.var.user.id ? 'is owned by you' : 'is owned by someone else'
      return c.json({ message: `A template with this title already exists and ${whose}.` }, 409)
    }
  }
  renderHtmlFields(updates)
  const now = Date.now()
  const cols: Record<string, string> = {
    name: 'name',
    license: 'license',
    category: 'category',
    language: 'language',
    authorMD: 'author_md',
    descriptionMD: 'description_md',
    author: 'author',
    description: 'description',
  }
  const sets: string[] = []
  const vals: unknown[] = []
  for (const [k, v] of Object.entries(updates)) {
    sets.push(`${cols[k]} = ?`)
    vals.push(v)
  }
  sets.push('last_updated = ?')
  vals.push(now)
  await c.env.DB.prepare(`UPDATE templates SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, id).run()
  return c.json({ ...updates, lastUpdated: new Date(now).toISOString() })
})

templatesApp.delete('/template/:id/delete', async c => {
  const id = c.req.param('id')
  const t = isId(id) ? await getTemplateById(c.env.DB, id) : null
  if (!t) return c.json({ message: 'Template not found' }, 404)
  if (!canManageTemplate(c, t)) return forbidden(c)
  await c.env.DB.prepare('DELETE FROM templates WHERE id = ?').bind(id).run()
  await deleteTemplateAssets(c.env, id, t.version)
  return c.body(null, 200)
})

// ---------- publish a project as a template ----------
templatesApp.post('/template/new/:projectId', async c => {
  const projectId = c.req.param('projectId')
  if (!isId(projectId)) return c.json({ message: 'project not found' }, 404)
  const { project } = await requireProject(c, projectId, 'read')
  const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>
  validateTemplateInput(body)
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name) return c.json({ message: 'Template title is required.' }, 400)

  const existing = await getTemplateByName(c.env.DB, name)
  // Someone else's (or a built-in) template with this title can never be overwritten, override or not.
  if (existing && !canManageTemplate(c, existing)) {
    return c.json({ canOverride: false, message: 'A template with this title already exists and is owned by someone else. Please choose another title.' }, 409)
  }
  if (existing && body.override !== true) {
    return c.json({ canOverride: true, message: 'A template with this title already exists and is owned by you. Do you want to overwrite it?' }, 409)
  }

  const tree = await loadTree(c.env.DB, projectId)
  const rootDoc = project.root_doc_id ? tree.get(project.root_doc_id) : undefined
  const mainFile = rootDoc ? tree.path(rootDoc.id) : 'main.tex'
  const [zip, pdf] = await Promise.all([buildProjectZip(c.env, projectId), compiledPdf(c.env, projectId, body.build)])

  const fields = renderHtmlFields({
    descriptionMD: typeof body.descriptionMD === 'string' ? body.descriptionMD : '',
    authorMD: typeof body.authorMD === 'string' ? body.authorMD : '',
  }) as { descriptionMD: string; authorMD: string; description: string; author: string }
  const id = existing?.id ?? newObjectId()
  const version = existing ? existing.version + 1 : 1
  const now = Date.now()

  await c.env.BLOBS.put(R2Keys.template(id, version, 'zip'), zip, { httpMetadata: { contentType: 'application/zip' } })
  if (pdf) await c.env.BLOBS.put(R2Keys.template(id, version, 'pdf'), pdf, { httpMetadata: { contentType: 'application/pdf' } })

  await c.env.DB.prepare(
    `INSERT INTO templates (id, name, category, description, description_md, author, author_md, license, main_file, compiler, image_name, language, version, owner_id, last_updated)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
     ON CONFLICT(id) DO UPDATE SET name = ?2, category = ?3, description = ?4, description_md = ?5, author = ?6, author_md = ?7,
       license = ?8, main_file = ?9, compiler = ?10, image_name = ?11, language = ?12, version = ?13, last_updated = ?15`,
  )
    .bind(
      id,
      name,
      typeof body.category === 'string' ? body.category : '',
      fields.description,
      fields.descriptionMD,
      fields.author,
      fields.authorMD,
      typeof body.license === 'string' ? body.license : '',
      mainFile,
      project.compiler || 'pdflatex',
      project.image_name,
      project.spell_check_language || 'en',
      version,
      c.var.user.id,
      now,
    )
    .run()
  if (existing) await deleteTemplateAssets(c.env, id, existing.version)
  return c.json({ template_id: id, hasPdf: !!pdf })
})

// ---------- create a project from a template ----------
/**
 * Confirmation page for "Open as template". It used to auto-submit (embedding the user's CSRF
 * token), so a cross-site link could create a project in the victim's account; now the user has to
 * click. The project name is editable and the settings are shown; framing is denied (clickjacking).
 */
async function renderOpenTemplateConfirm(c: AppContext, t: TemplateRow, f: Record<string, string | undefined>) {
  const hidden = (['_csrf', 'templateId', 'templateVersionId', 'compiler', 'imageName', 'mainFile', 'language'] as const)
    .filter(n => f[n] !== undefined && f[n] !== '')
    .map(n => `<input type="hidden" name="${n}" value="${escapeHtml(f[n]!)}">`)
    .join('')
  const details = [
    ['Compiler', f.compiler],
    ['TeX Live image', f.imageName],
    ['Main file', f.mainFile],
    ['Language', f.language],
  ]
    .filter(([, v]) => v)
    .map(([k, v]) => `<dt>${escapeHtml(k!)}</dt><dd>${escapeHtml(v!)}</dd>`)
    .join('')
  const body = `<main class="content content-alt" id="main-content"><div class="container"><div class="row"><div class="col-lg-6 offset-lg-3"><div class="card"><div class="card-body">
<h1 class="h3">Open template</h1>
<p>Create a new project from the template <strong>${escapeHtml(t.name)}</strong>?</p>
<form id="open-template-form" method="POST" action="/project/new/template">${hidden}
<div class="form-group mb-3"><label class="form-label" for="open-template-name">Project name</label>
<input class="form-control" id="open-template-name" type="text" name="templateName" maxlength="150" required value="${escapeHtml(f.templateName ?? t.name)}"></div>
${details ? `<dl class="small">${details}</dl>` : ''}
<div class="d-flex gap-2"><button type="submit" class="btn btn-primary">Create project</button>
<a class="btn btn-secondary" href="/template/${escapeHtml(t.id)}">Cancel</a></div>
</form></div></div></div></div></div></main>`
  let html: string
  try {
    html = renderShell({
      manifest: await loadManifest(c.env.ASSETS),
      entrypoint: 'marketing',
      title: 'Open template',
      bodyClasses: ['website-redesign'],
      metas: [meta.str('ol-baseAssetPath', '/'), meta.json('ol-i18n', { currentLangCode: 'en' })],
      body,
    })
  } catch {
    html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Open template</title></head><body>${body}</body></html>`
  }
  const res = htmlResponse(html)
  res.headers.set('X-Frame-Options', 'DENY')
  res.headers.set('Content-Security-Policy', "frame-ancestors 'none'")
  return res
}

templatesApp.get('/project/new/template/:id', async c => {
  const id = c.req.param('id')
  const t = isId(id) ? await getTemplateById(c.env.DB, id) : null
  if (!t) return notFoundPage(c)
  const q = c.req.query()
  return renderOpenTemplateConfirm(c, t, {
    _csrf: await getCsrfToken(c),
    templateId: id,
    templateVersionId: /^\d+$/.test(q.id ?? '') ? q.id : String(t.version),
    templateName: q.templateName || t.name,
    compiler: q.latexEngine || t.compiler,
    imageName: q.texImage || t.image_name || undefined,
    mainFile: q.mainFile || t.main_file,
    language: q.language || t.language,
  })
})

templatesApp.post('/project/new/template', async c => {
  if (isCrossSiteRequest(c)) return c.json({ message: 'Cross-site request refused' }, 403)
  const ct = c.req.header('content-type') ?? ''
  let b: Record<string, string> = {}
  if (ct.includes('application/json')) {
    const j = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>
    for (const [k, v] of Object.entries(j)) if (typeof v === 'string' || typeof v === 'number') b[k] = String(v)
  } else {
    const form = await c.req.formData().catch(() => null)
    form?.forEach((v, k) => {
      if (typeof v === 'string') b[k] = v
    })
  }
  const t = isId(b.templateId) ? await getTemplateById(c.env.DB, b.templateId) : null
  if (!t) return c.json({ message: 'Template not found' }, 404)
  // Only the current version is stored (older versions are deleted on re-publish).
  const zip = await getTemplateZip(c.env, t)
  if (!zip) return c.json({ message: 'Template files are missing' }, 404)

  let name: string
  try {
    name = validateProjectName((b.templateName || t.name).slice(0, 150))
  } catch {
    name = 'Untitled'
  }
  const projectId = await createProjectFromZip(c.env, c.var.user, name, zip)

  // TemplatesManager.createProjectFromV1Template: compiler, image, language, root doc from mainFile
  const sets: string[] = []
  const vals: unknown[] = []
  const compiler = compilerOf(b.compiler || t.compiler)
  if (compiler) sets.push('compiler = ?'), vals.push(compiler)
  const imageName = b.imageName || t.image_name
  if (imageName) sets.push('image_name = ?'), vals.push(imageName)
  const language = b.language || t.language
  if (language && /^[A-Za-z_-]{2,20}$/.test(language)) sets.push('spell_check_language = ?'), vals.push(language)
  const mainFile = (b.mainFile || t.main_file || '').replace(/^\/+/, '')
  if (mainFile) {
    const tree = await loadTree(c.env.DB, projectId)
    const doc = tree.findByPath(mainFile)
    if (doc?.type === 'doc') sets.push('root_doc_id = ?'), vals.push(doc.id)
  }
  if (sets.length) await c.env.DB.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, projectId).run()

  const redirect = `/project/${projectId}`
  if ((c.req.header('accept') ?? '').includes('application/json') || ct.includes('application/json')) {
    return c.json({ redir: redirect, project_id: projectId })
  }
  return c.redirect(redirect, 303)
})
