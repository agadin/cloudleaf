/** HTML page routes: dashboard, editor, account settings. Renderers come from worker/src/pages. */
import * as pages from '../../pages'
import type { EditorPageData, ProjectListPageData } from '../../pages/types'
import { getCsrfToken } from '../auth'
import { buildUserSettings, getUserRow, iso, learnedWords } from '../db'
import { requireProject, router, type C } from '../http'
import { ApiError } from '../ops'
import { getProjectsList } from './projects'
import { getTags } from './user'
import { getCloudleafSettings } from './cloudleaf-settings'
import { isInstanceAdmin } from './sharing'
import { authMode } from '../../auth/mode'

export const pagesApp = router()

type Renderer<D> = (c: C, data: D) => Response | Promise<Response>
/** Local adapter: use the worker/src/pages renderer when present, otherwise a minimal placeholder shell. */
function renderer<D>(name: string): Renderer<D> {
  const fn = (pages as Record<string, unknown>)[name]
  if (typeof fn === 'function') return fn as Renderer<D>
  return (c, data) =>
    c.html(
      `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Cloudleaf</title>` +
        `<meta name="ol-csrfToken" content="${escapeHtml((data as any).csrfToken ?? '')}"></head>` +
        `<body><p>Cloudleaf: page renderer <code>${name}</code> is not available yet.</p>` +
        `<script type="application/json" id="cloudleaf-page-data">${escapeHtml(JSON.stringify(data))}</script></body></html>`,
    )
}
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`)

async function base(c: C) {
  const row = await getUserRow(c.env.DB, c.var.user.id)
  if (!row) throw new ApiError(500)
  return {
    user: c.var.user,
    csrfToken: await getCsrfToken(c),
    userSettings: buildUserSettings(row) as EditorPageData['userSettings'],
    signUpDate: iso(row.sign_up_date) ?? undefined,
  }
}

async function dashboard(c: C) {
  const [b, list, tags] = await Promise.all([base(c), getProjectsList(c, { sort: { by: 'lastUpdated', order: 'desc' } }), getTags(c.env.DB, c.var.user.id)])
  const data: ProjectListPageData = {
    ...b,
    projects: list.projects as ProjectListPageData['projects'],
    totalSize: list.totalSize,
    tags,
    currentUrl: new URL(c.req.url).pathname,
    userEmails: [{ email: c.var.user.email, default: true, confirmedAt: b.signUpDate }],
  }
  return renderer<ProjectListPageData>('renderProjectListPage')(c, data)
}
pagesApp.get('/', c => c.redirect('/project'))
pagesApp.get('/project', dashboard)
for (const f of ['owned', 'shared', 'archived', 'trashed', 'untagged']) pagesApp.get(`/project/${f}`, dashboard)
pagesApp.get('/project/tags/:tag', dashboard)

async function editor(c: C, detachRole: '' | 'detacher' | 'detached') {
  const id = c.req.param('id')!
  if (!/^[0-9a-f]{24}$/.test(id)) throw new ApiError(404)
  const { project } = await requireProject(c, id, 'read')
  const [b, words, tags, prefs] = await Promise.all([
    base(c),
    learnedWords(c.env.DB, c.var.user.id),
    getTags(c.env.DB, c.var.user.id),
    getCloudleafSettings(c.env.DB, c.var.user.id), // Settings → Compiler
  ])
  await c.env.DB.prepare('UPDATE projects SET last_opened = ? WHERE id = ?').bind(Date.now(), id).run()
  const data: EditorPageData = {
    ...b,
    projectId: id,
    projectName: project.name,
    learnedWords: words,
    projectTags: tags.filter(t => t.project_ids.includes(id)),
    detachRole,
    compileTimeout: prefs.compileTimeoutS,
    defaultLatexCompiler: prefs.defaultCompiler,
    cloudleafCompileDefaults: { draft: prefs.draftDefault, stopOnFirstError: prefs.stopOnFirstErrorDefault },
    showTemplatesManager: true,
    cloudleafSharing: { authMode: authMode(c.env), isInstanceAdmin: await isInstanceAdmin(c.env, c.var.user.id) },
  }
  return renderer<EditorPageData>('renderEditorPage')(c, data)
}
pagesApp.get('/project/:id{[0-9a-f]+}', c => editor(c, ''))
pagesApp.get('/project/:id{[0-9a-f]+}/detacher', c => editor(c, 'detacher'))
pagesApp.get('/project/:id{[0-9a-f]+}/detached', c => editor(c, 'detached'))

// Cloudleaf: the account settings page is replaced by the /settings view
// (routes/cloudleaf-settings.ts). Browsers keep the URL fragment (e.g. #github-sync) across the redirect.
pagesApp.get('/user/settings', c => c.redirect('/settings'))
