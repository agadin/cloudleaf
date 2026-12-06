/** User settings, spelling dictionary, tags (Overleaf web API shapes). */
import { invalidateUserCache } from '../auth'
import { getUserRow, iso, parseJson, USER_FEATURES } from '../db'
import { isHexId, jsonBody, router } from '../http'
import { newObjectId } from '../../lib/ids'
import { ApiError } from '../ops'

export const userApp = router()

// UserController.updateUserSettings: body key → ace key (+ coercions)
const ACE_KEYS: Record<string, { key: string; coerce?: (v: any) => any }> = {
  mode: { key: 'mode' },
  editorTheme: { key: 'theme' },
  editorLightTheme: { key: 'lightTheme' },
  editorDarkTheme: { key: 'darkTheme' },
  overallTheme: { key: 'overallTheme' },
  fontSize: { key: 'fontSize', coerce: Number },
  autoComplete: { key: 'autoComplete', coerce: Boolean },
  autoPairDelimiters: { key: 'autoPairDelimiters', coerce: Boolean },
  spellCheckLanguage: { key: 'spellCheckLanguage', coerce: String },
  pdfViewer: { key: 'pdfViewer' },
  syntaxValidation: { key: 'syntaxValidation', coerce: Boolean },
  previewTabs: { key: 'previewTabs', coerce: Boolean },
  fontFamily: { key: 'fontFamily' },
  lineHeight: { key: 'lineHeight' },
  mathPreview: { key: 'mathPreview', coerce: Boolean },
  breadcrumbs: { key: 'breadcrumbs', coerce: Boolean },
  editorTabs: { key: 'editorTabs', coerce: Boolean },
  nonBlinkingCursor: { key: 'nonBlinkingCursor', coerce: Boolean },
  referencesSearchMode: { key: 'referencesSearchMode', coerce: v => (v === 'simple' ? 'simple' : 'advanced') },
  darkModePdf: { key: 'darkModePdf', coerce: Boolean },
  floatingMenu: { key: 'floatingMenu', coerce: Boolean },
}
const clean = (s: string) => s.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim().slice(0, 255)

userApp.post('/user/settings', async c => {
  const b = await jsonBody(c)
  const db = c.env.DB
  const user = await getUserRow(db, c.var.user.id)
  if (!user) throw new ApiError(404)
  const ace = parseJson<Record<string, any>>(user.ace_json, {})
  let aceChanged = false
  for (const [bodyKey, { key, coerce }] of Object.entries(ACE_KEYS)) {
    if (b[bodyKey] == null) continue
    ace[key] = coerce ? coerce(b[bodyKey]) : b[bodyKey]
    aceChanged = true
  }
  for (const k of ['zotero', 'mendeley', 'papers']) {
    if (b[k] != null && typeof b[k] === 'object') {
      ace[k] = { ...(ace[k] ?? {}), ...b[k] }
      aceChanged = true
    }
  }
  const sets: string[] = []
  const vals: unknown[] = []
  for (const [bodyKey, col] of [['first_name', 'first_name'], ['last_name', 'last_name'], ['role', 'role'], ['institution', 'institution']]) {
    if (typeof b[bodyKey] === 'string') {
      sets.push(`${col} = ?`)
      vals.push(clean(b[bodyKey]))
    }
  }
  if (aceChanged) {
    sets.push('ace_json = ?')
    vals.push(JSON.stringify(ace))
  }
  if (sets.length) {
    await db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, user.id).run()
    invalidateUserCache()
  }
  // email changes are ignored: identity comes from Cloudflare Access
  return c.body(null, 200)
})

userApp.get('/user/emails', async c => {
  const user = await getUserRow(c.env.DB, c.var.user.id)
  return c.json([{ email: c.var.user.email, default: true, confirmedAt: iso(user?.sign_up_date ?? Date.now()), lastConfirmedAt: iso(Date.now()) }])
})

userApp.get('/user/features', c => c.json(USER_FEATURES))

userApp.get('/user/personal_info', c =>
  c.json({ id: c.var.user.id, email: c.var.user.email, first_name: c.var.user.firstName, last_name: c.var.user.lastName }),
)

// /user/contacts: routes/sharing.ts

// ---------- spelling ----------
userApp.post('/spelling/learn', async c => {
  const word = (await jsonBody(c)).word
  if (typeof word !== 'string' || !word || word.length > 100) throw new ApiError(400)
  await c.env.DB.prepare('INSERT OR IGNORE INTO spelling_words (user_id, word) VALUES (?, ?)').bind(c.var.user.id, word).run()
  return c.body(null, 204)
})
userApp.post('/spelling/unlearn', async c => {
  const word = (await jsonBody(c)).word
  if (typeof word !== 'string') throw new ApiError(400)
  await c.env.DB.prepare('DELETE FROM spelling_words WHERE user_id = ? AND word = ?').bind(c.var.user.id, word).run()
  return c.body(null, 204)
})
userApp.get('/spelling/dict', async c => {
  const rs = await c.env.DB.prepare('SELECT word FROM spelling_words WHERE user_id = ? ORDER BY word').bind(c.var.user.id).all<{ word: string }>()
  return c.json(rs.results.map(r => r.word))
})

// ---------- tags ----------
export async function getTags(db: D1Database, userId: string) {
  const [tags, links] = await Promise.all([
    db.prepare('SELECT id, name, color FROM tags WHERE user_id = ? ORDER BY name').bind(userId).all<{ id: string; name: string; color: string | null }>(),
    db.prepare('SELECT tp.tag_id, tp.project_id FROM tag_projects tp JOIN tags t ON t.id = tp.tag_id WHERE t.user_id = ?').bind(userId).all<{ tag_id: string; project_id: string }>(),
  ])
  return tags.results.map(t => ({
    _id: t.id,
    user_id: userId,
    name: t.name,
    color: t.color ?? undefined,
    project_ids: links.results.filter(l => l.tag_id === t.id).map(l => l.project_id),
  }))
}

const COLOR_RE = /^(#[0-9a-fA-F]{6}|hsl\(\d+, 70%, 45%\))$/
const tagName = (n: unknown) => {
  if (typeof n !== 'string' || !n.trim() || n.length > 50) throw new ApiError(400)
  return n.trim()
}
const tagColor = (col: unknown) => (typeof col === 'string' && COLOR_RE.test(col) ? col : null)

async function ownTag(db: D1Database, userId: string, tagId: string) {
  if (!isHexId(tagId)) throw new ApiError(404)
  const t = await db.prepare('SELECT id FROM tags WHERE id = ? AND user_id = ?').bind(tagId, userId).first()
  if (!t) throw new ApiError(404)
}

userApp.get('/tag', async c => c.json(await getTags(c.env.DB, c.var.user.id)))

userApp.post('/tag', async c => {
  const b = await jsonBody(c)
  const name = tagName(b.name)
  const color = tagColor(b.color)
  const existing = await c.env.DB.prepare('SELECT id, color FROM tags WHERE user_id = ? AND name = ?').bind(c.var.user.id, name).first<{ id: string; color: string | null }>()
  if (existing) return c.json({ _id: existing.id, user_id: c.var.user.id, name, color: existing.color ?? undefined, project_ids: [] })
  const id = newObjectId()
  await c.env.DB.prepare('INSERT INTO tags (id, user_id, name, color) VALUES (?, ?, ?, ?)').bind(id, c.var.user.id, name, color).run()
  return c.json({ _id: id, user_id: c.var.user.id, name, color: color ?? undefined, project_ids: [] })
})

userApp.post('/tag/:tagId/edit', async c => {
  const tagId = c.req.param('tagId')
  await ownTag(c.env.DB, c.var.user.id, tagId)
  const b = await jsonBody(c)
  await c.env.DB.prepare('UPDATE tags SET name = ?, color = ? WHERE id = ?').bind(tagName(b.name), tagColor(b.color), tagId).run()
  return c.body(null, 204)
})

userApp.post('/tag/:tagId/rename', async c => {
  const tagId = c.req.param('tagId')
  await ownTag(c.env.DB, c.var.user.id, tagId)
  await c.env.DB.prepare('UPDATE tags SET name = ? WHERE id = ?').bind(tagName((await jsonBody(c)).name), tagId).run()
  return c.body(null, 204)
})

userApp.delete('/tag/:tagId', async c => {
  const tagId = c.req.param('tagId')
  await ownTag(c.env.DB, c.var.user.id, tagId)
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM tag_projects WHERE tag_id = ?').bind(tagId),
    c.env.DB.prepare('DELETE FROM tags WHERE id = ?').bind(tagId),
  ])
  return c.body(null, 204)
})

async function addProjects(db: D1Database, tagId: string, ids: string[]) {
  const valid = ids.filter(isHexId)
  if (valid.length) await db.batch(valid.map(pid => db.prepare('INSERT OR IGNORE INTO tag_projects (tag_id, project_id) VALUES (?, ?)').bind(tagId, pid)))
}
async function removeProjects(db: D1Database, tagId: string, ids: string[]) {
  const valid = ids.filter(isHexId)
  if (valid.length) await db.batch(valid.map(pid => db.prepare('DELETE FROM tag_projects WHERE tag_id = ? AND project_id = ?').bind(tagId, pid)))
}

userApp.post('/tag/:tagId/projects', async c => {
  const tagId = c.req.param('tagId')
  await ownTag(c.env.DB, c.var.user.id, tagId)
  const ids = (await jsonBody(c)).projectIds
  await addProjects(c.env.DB, tagId, Array.isArray(ids) ? ids : [])
  return c.body(null, 204)
})
userApp.post('/tag/:tagId/project/:projectId', async c => {
  const tagId = c.req.param('tagId')
  await ownTag(c.env.DB, c.var.user.id, tagId)
  await addProjects(c.env.DB, tagId, [c.req.param('projectId')])
  return c.body(null, 204)
})
userApp.delete('/tag/:tagId/project/:projectId', async c => {
  const tagId = c.req.param('tagId')
  await ownTag(c.env.DB, c.var.user.id, tagId)
  await removeProjects(c.env.DB, tagId, [c.req.param('projectId')])
  return c.body(null, 204)
})
userApp.post('/tag/:tagId/projects/remove', async c => {
  const tagId = c.req.param('tagId')
  await ownTag(c.env.DB, c.var.user.id, tagId)
  const ids = (await jsonBody(c)).projectIds
  await removeProjects(c.env.DB, tagId, Array.isArray(ids) ? ids : [])
  return c.body(null, 204)
})
