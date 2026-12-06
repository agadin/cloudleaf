/** D1 `templates` rows + R2 assets (R2Keys.template) for the template gallery. */
import type { Env } from '../contracts'
import { R2Keys } from '../contracts'
import { htmlToPlainText, markdownToHtml, markdownToLinksOnly } from './markdown'
import { seedTemplate, seedZip } from './seed'

export interface TemplateRow {
  id: string
  name: string
  category: string
  description: string
  description_md: string
  author: string
  author_md: string
  license: string
  main_file: string
  compiler: string
  image_name: string | null
  language: string
  version: number
  owner_id: string | null
  last_updated: number
}

/** Upstream limits (TemplateGalleryHelper.validateTemplateInput). */
export const MAX_NAME_LENGTH = 150
export const MAX_FORM_INPUT_LENGTH = 512
export const MAX_DESCRIPTION_LENGTH = 4096

export class TemplateInputError extends Error {}

export function validateTemplateInput(b: { name?: unknown; descriptionMD?: unknown; authorMD?: unknown; license?: unknown; category?: unknown; language?: unknown }) {
  const len = (v: unknown) => (typeof v === 'string' ? v.length : 0)
  for (const k of ['name', 'descriptionMD', 'authorMD', 'license', 'category', 'language'] as const) {
    if (b[k] !== undefined && b[k] !== null && typeof b[k] !== 'string') throw new TemplateInputError(`Invalid ${k}.`)
  }
  if (len(b.name) > MAX_NAME_LENGTH) throw new TemplateInputError(`Template title exceeds the maximum length of ${MAX_NAME_LENGTH} characters.`)
  if (len(b.descriptionMD) > MAX_DESCRIPTION_LENGTH)
    throw new TemplateInputError(`Template description exceeds the maximum length of ${MAX_DESCRIPTION_LENGTH} characters.`)
  if (len(b.authorMD) > MAX_FORM_INPUT_LENGTH) throw new TemplateInputError('Author name is too long.')
  if (len(b.license) > MAX_FORM_INPUT_LENGTH) throw new TemplateInputError('License name is too long.')
  if (len(b.category) > MAX_FORM_INPUT_LENGTH || len(b.language) > MAX_FORM_INPUT_LENGTH) throw new TemplateInputError('Value is too long.')
}

/** renderTemplateHtmlFields: fills description/author HTML from the markdown fields that are present. */
export function renderHtmlFields<T extends { descriptionMD?: string; authorMD?: string; description?: string; author?: string }>(u: T): T {
  if (u.descriptionMD !== undefined) u.description = markdownToHtml(u.descriptionMD)
  if (u.authorMD !== undefined) u.author = markdownToLinksOnly(u.authorMD)
  return u
}

const iso = (ms: number) => new Date(ms).toISOString()

/** TemplateGalleryManager._formatTemplateForPage */
export function formatForPage(t: TemplateRow) {
  return {
    id: t.id,
    version: String(t.version),
    category: t.category,
    name: t.name,
    author: t.author,
    authorMD: t.author_md,
    description: t.description,
    descriptionMD: t.description_md,
    license: t.license,
    lastUpdated: iso(t.last_updated),
    owner: t.owner_id ?? '',
    mainFile: t.main_file,
    compiler: t.compiler,
    imageName: t.image_name ?? undefined,
    language: t.language,
  }
}

/** TemplateGalleryManager._formatTemplateForList */
export function formatForList(t: TemplateRow) {
  return {
    id: t.id,
    version: String(t.version),
    name: t.name,
    author: htmlToPlainText(t.author),
    description: htmlToPlainText(t.description),
    lastUpdated: iso(t.last_updated),
  }
}

export async function getTemplateById(db: D1Database, id: string) {
  return db.prepare('SELECT * FROM templates WHERE id = ?').bind(id).first<TemplateRow>()
}

export async function getTemplateByName(db: D1Database, name: string, excludeId?: string) {
  return db
    .prepare('SELECT * FROM templates WHERE name = ?1 AND id != ?2 ORDER BY last_updated DESC LIMIT 1')
    .bind(name, excludeId ?? '')
    .first<TemplateRow>()
}

export async function listTemplates(db: D1Database, category: string, by = 'lastUpdated', order = 'desc') {
  if (!['lastUpdated', 'name'].includes(by) || !['asc', 'desc'].includes(order)) throw new TemplateInputError('Invalid sorting criteria')
  const col = by === 'name' ? 'name COLLATE NOCASE' : 'last_updated'
  const dir = order === 'asc' ? 'ASC' : 'DESC'
  const rs =
    category === 'all' || !category
      ? await db.prepare(`SELECT * FROM templates ORDER BY ${col} ${dir}`).all<TemplateRow>()
      : await db.prepare(`SELECT * FROM templates WHERE category = ? ORDER BY ${col} ${dir}`).bind(`/templates/${category}`).all<TemplateRow>()
  const templates = rs.results.map(formatForList)
  return { totalSize: templates.length, templates }
}

/** Template zip bytes; built-in templates are materialised into R2 on first use. */
export async function getTemplateZip(env: Env, t: Pick<TemplateRow, 'id' | 'version'>): Promise<Uint8Array | null> {
  const key = R2Keys.template(t.id, t.version, 'zip')
  const obj = await env.BLOBS.get(key)
  if (obj) return new Uint8Array(await obj.arrayBuffer())
  const seed = seedTemplate(t.id)
  if (!seed || t.version !== 1) return null
  const zip = seedZip(seed)
  await env.BLOBS.put(key, zip, { httpMetadata: { contentType: 'application/zip' } })
  return zip
}

/**
 * Built-in templates' PDFs ship as static assets (frontend/web/public/seed-templates/<id>.pdf,
 * compiled from seed.ts with TeX Live 2025); copy one into R2 the first time it is requested.
 * Returns true when the R2 object exists afterwards.
 */
export async function ensureSeedPdf(env: Env, t: Pick<TemplateRow, 'id' | 'version'>, version: number): Promise<boolean> {
  const key = R2Keys.template(t.id, version, 'pdf')
  if (await env.BLOBS.head(key)) return true
  if (!seedTemplate(t.id) || version !== 1 || t.version !== 1 || !env.ASSETS) return false
  try {
    const res = await env.ASSETS.fetch(new Request(`https://assets.local/seed-templates/${t.id}.pdf`))
    if (!res.ok) {
      await res.body?.cancel()
      return false
    }
    await env.BLOBS.put(key, await res.arrayBuffer(), { httpMetadata: { contentType: 'application/pdf' } })
    return true
  } catch {
    return false
  }
}

export async function deleteTemplateAssets(env: Env, id: string, version: number) {
  await env.BLOBS.delete([R2Keys.template(id, version, 'zip'), R2Keys.template(id, version, 'pdf')])
}
