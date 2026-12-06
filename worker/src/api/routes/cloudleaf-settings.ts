/**
 * Cloudleaf settings page: `/settings` (Claude-style settings view) and its API.
 *
 *   GET  /settings                                   HTML page (renderCloudleafSettingsPage)
 *   GET  /user/settings                              → 302 /settings (see routes/pages.ts)
 *   GET  /api/cloudleaf/settings                     { settings, defaults, spellCheckLanguage, info }
 *   POST /api/cloudleaf/settings                     partial update of CL_SETTINGS keys → { settings }
 *   GET  /api/cloudleaf/settings/usage               compile/container accounting + estimates
 *   GET  /api/cloudleaf/settings/storage[?refresh=1] R2 bytes summed per user (+ D1 size), cached
 *   GET  /api/cloudleaf/settings/github-links        per-project GitHub link overview
 *   GET/PUT /api/cloudleaf/settings/ai-providers      AI provider per feature (worker/src/ai/provider-settings.ts)
 *   POST /api/cloudleaf/settings/ai-providers/test   tiny test request → { ok, latencyMs, error? }
 *
 * Overleaf editor preferences keep using `POST /user/settings` (routes/user.ts); this module only
 * stores the Cloudleaf-specific ones (table `cloudleaf_settings`, migration 0600).
 */
import type { Env } from '../../contracts'
import * as pages from '../../pages'
import { getCsrfToken } from '../auth'
import { authMode, sourceUrl } from '../../auth/mode'
import { buildUserSettings, getUserRow, iso, parseJson, spellCheckLanguageOf } from '../db'
import { jsonBody, router, type C } from '../http'
import { ApiError } from '../ops'
import { providerSettingsHandlers } from '../../ai/provider-settings'

export const cloudleafSettingsApp = router()

// ---------------------------------------------------------------------------
// Settings schema

export const AI_INLINE_MODES = ['off', 'code-math', 'everywhere'] as const
export const COMPILERS = ['pdflatex', 'latex', 'xelatex', 'lualatex'] as const
export const DEFAULT_COMPILE_TIMEOUT_S = 240
export const DEFAULT_IDLE_MS = 300_000
export const TEXLIVE_IMAGE = 'TeX Live 2025'

export interface CloudleafSettings {
  /** AI ghost-text mode (was localStorage `cloudleaf.ai.inlineMode`). */
  aiInlineMode: (typeof AI_INLINE_MODES)[number]
  /** Compiler for new projects and the editor's default. */
  defaultCompiler: (typeof COMPILERS)[number]
  /** clsi compile timeout (seconds). */
  compileTimeoutS: number
  /** Compile container inactivity timeout (ms); null = the Worker's COMPILER_IDLE_MS. */
  containerIdleMs: number | null
  /** Default of the editor's "Draft mode" / "Stop on first error" toggles (per-project localStorage wins). */
  draftDefault: boolean
  stopOnFirstErrorDefault: boolean
  /** Dashboard folder new projects are filed into (dashboard folders; null = none). */
  defaultFolderId: string | null
}

export const CL_DEFAULTS: CloudleafSettings = {
  aiInlineMode: 'code-math',
  defaultCompiler: 'pdflatex',
  compileTimeoutS: DEFAULT_COMPILE_TIMEOUT_S,
  containerIdleMs: null,
  draftDefault: false,
  stopOnFirstErrorDefault: false,
  defaultFolderId: null,
}

type Validator = (v: unknown) => { ok: true; value: unknown } | { ok: false }
const ok = (value: unknown) => ({ ok: true as const, value })
const bad = { ok: false as const }
const oneOf =
  (vals: readonly string[]): Validator =>
  v =>
    typeof v === 'string' && vals.includes(v) ? ok(v) : bad
const intIn =
  (min: number, max: number, nullable = false): Validator =>
  v => {
    if (v === null && nullable) return ok(null)
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
    return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max ? ok(n) : bad
  }
const bool: Validator = v => (typeof v === 'boolean' ? ok(v) : bad)

export const CL_VALIDATORS: Record<keyof CloudleafSettings, Validator> = {
  aiInlineMode: oneOf(AI_INLINE_MODES),
  defaultCompiler: oneOf(COMPILERS),
  compileTimeoutS: intIn(10, 600),
  containerIdleMs: intIn(60_000, 3_600_000, true),
  draftDefault: bool,
  stopOnFirstErrorDefault: bool,
  defaultFolderId: v => (v === null || v === '' ? ok(null) : typeof v === 'string' && /^[\w-]{1,64}$/.test(v) ? ok(v) : bad),
}

/** Stored settings merged over the defaults; tolerant of a missing table/DB (returns defaults). */
export async function getCloudleafSettings(db: D1Database | undefined, userId: string): Promise<CloudleafSettings> {
  try {
    if (!db) return { ...CL_DEFAULTS }
    const row = await db.prepare('SELECT settings_json FROM cloudleaf_settings WHERE user_id = ?').bind(userId).first<{ settings_json: string }>()
    return sanitize(parseJson<Record<string, unknown>>(row?.settings_json, {}))
  } catch {
    return { ...CL_DEFAULTS }
  }
}

function sanitize(raw: Record<string, unknown>): CloudleafSettings {
  const out: Record<string, unknown> = { ...CL_DEFAULTS }
  for (const [k, validate] of Object.entries(CL_VALIDATORS)) {
    if (!(k in raw)) continue
    const r = validate(raw[k])
    if (r.ok) out[k] = r.value
  }
  return out as unknown as CloudleafSettings
}

/** Validates a partial update; throws 400 listing the invalid keys. Unknown keys are rejected too. */
export function validatePatch(body: Record<string, unknown>): Partial<CloudleafSettings> {
  const patch: Record<string, unknown> = {}
  const invalid: string[] = []
  for (const [k, v] of Object.entries(body)) {
    const validate = CL_VALIDATORS[k as keyof CloudleafSettings]
    if (!validate) {
      invalid.push(k)
      continue
    }
    const r = validate(v)
    if (r.ok) patch[k] = r.value
    else invalid.push(k)
  }
  if (invalid.length) throw new ApiError(400, { message: `Invalid setting(s): ${invalid.join(', ')}`, invalid })
  return patch as Partial<CloudleafSettings>
}

export async function saveCloudleafSettings(db: D1Database, userId: string, patch: Partial<CloudleafSettings>): Promise<CloudleafSettings> {
  const row = await db.prepare('SELECT settings_json FROM cloudleaf_settings WHERE user_id = ?').bind(userId).first<{ settings_json: string }>()
  const merged = { ...parseJson<Record<string, unknown>>(row?.settings_json, {}), ...patch }
  const clean = sanitize(merged)
  // store only non-default keys so future default changes apply
  const stored: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(clean)) if (v !== CL_DEFAULTS[k as keyof CloudleafSettings]) stored[k] = v
  await db
    .prepare(
      `INSERT INTO cloudleaf_settings (user_id, settings_json, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (user_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
    )
    .bind(userId, JSON.stringify(stored), Date.now())
    .run()
  return clean
}

/**
 * Settings → Projects → "Folder for new projects": files a freshly created project into the user's
 * default dashboard folder (project_folders / project_folder_items, migration 0500). Never throws.
 */
export async function fileIntoDefaultFolder(env: Pick<Env, 'DB'>, userId: string, projectId: string): Promise<void> {
  try {
    const { defaultFolderId } = await getCloudleafSettings(env.DB, userId)
    if (!defaultFolderId) return
    await env.DB.prepare(
      `INSERT OR IGNORE INTO project_folder_items (user_id, project_id, folder_id)
       SELECT ?1, ?2, id FROM project_folders WHERE id = ?3 AND user_id = ?1`,
    )
      .bind(userId, projectId, defaultFolderId)
      .run()
  } catch {
    // folders table absent: nothing to do
  }
}

export const envIdleMs = (env: Pick<Env, 'COMPILER_IDLE_MS'>) => Number(env.COMPILER_IDLE_MS) || DEFAULT_IDLE_MS

/** What the compile route needs (timeout seconds + container idle ms). Never throws. */
export async function compilePrefsFor(env: Env, userId: string | undefined): Promise<{ timeoutS: number; idleMs: number }> {
  const s = userId ? await getCloudleafSettings(env.DB, userId) : CL_DEFAULTS
  return { timeoutS: s.compileTimeoutS, idleMs: s.containerIdleMs ?? envIdleMs(env) }
}

// ---------------------------------------------------------------------------
// Compile accounting (written by worker/src/compiler/routes.ts after each /compile)

export const utcDay = (now = new Date()) => now.toISOString().slice(0, 10)

export async function recordCompileUsage(
  db: D1Database | undefined,
  rec: { userId: string; ms: number; coldStart: boolean; idleMs: number },
  now = new Date(),
): Promise<void> {
  try {
    if (!db) return
    await db
      .prepare(
        `INSERT INTO compile_usage (user_id, day, compiles, compile_ms, cold_starts, idle_ms) VALUES (?1, ?2, 1, ?3, ?4, ?5)
         ON CONFLICT (user_id, day) DO UPDATE SET compiles = compiles + 1, compile_ms = compile_ms + excluded.compile_ms,
           cold_starts = cold_starts + excluded.cold_starts, idle_ms = idle_ms + excluded.idle_ms`,
      )
      .bind(rec.userId, utcDay(now), Math.max(0, Math.round(rec.ms)), rec.coldStart ? 1 : 0, rec.coldStart ? Math.round(rec.idleMs) : 0)
      .run()
  } catch (err) {
    console.error('compile_usage write failed', String(err))
  }
}

/**
 * Cloudflare Containers list prices (Workers Paid, 2026) for the instance in wrangler.jsonc
 * (2 vCPU / 3 GiB / 14 GB). Estimates ignore the monthly included allowance.
 */
export const CONTAINER_PRICING = {
  vcpu: 2,
  memoryGiB: 3,
  diskGB: 14,
  usdPerVcpuSecond: 0.00002,
  usdPerGiBSecond: 0.0000025,
  usdPerGBSecond: 0.00000007,
  included: '375 vCPU-min, 25 GiB-h memory and 200 GB-h disk per month are included in Workers Paid',
}

export interface CompileBucket {
  compiles: number
  compileSeconds: number
  coldStarts: number
  /** Estimated container awake time: compile time + one idle tail per cold start. */
  awakeSeconds: number
  usd: number
}

export function compileBucket(r: { compiles?: number | null; compile_ms?: number | null; cold_starts?: number | null; idle_ms?: number | null }): CompileBucket {
  const compileSeconds = (r.compile_ms ?? 0) / 1000
  const awakeSeconds = compileSeconds + (r.idle_ms ?? 0) / 1000
  const p = CONTAINER_PRICING
  const usd =
    compileSeconds * p.vcpu * p.usdPerVcpuSecond + awakeSeconds * (p.memoryGiB * p.usdPerGiBSecond + p.diskGB * p.usdPerGBSecond)
  return {
    compiles: r.compiles ?? 0,
    compileSeconds: Math.round(compileSeconds * 10) / 10,
    coldStarts: r.cold_starts ?? 0,
    awakeSeconds: Math.round(awakeSeconds),
    usd: Math.round(usd * 1_000_000) / 1_000_000,
  }
}

// ---------------------------------------------------------------------------
// Storage (R2 sizes summed per user, cached in cloudleaf_storage_cache)

export const STORAGE_CACHE_MS = 6 * 60 * 60 * 1000
const MAX_LIST_PAGES = 100 // 100k objects

export interface StorageReport {
  computedAt: string
  totalBytes: number
  objects: number
  categories: { key: string; label: string; bytes: number; objects: number }[]
  projects: { id: string; name: string; bytes: number }[]
  d1Bytes: number | null
  truncated: boolean
}

const CATEGORY_LABELS: Record<string, string> = {
  blobs: 'Uploaded files (images, PDFs, …)',
  docs: 'Large documents',
  history: 'History snapshots',
  output: 'Compile output (PDF, logs, cache)',
  templates: 'Templates',
  other: 'Other (backups, …)',
}

export async function computeStorage(env: Env, userId: string): Promise<StorageReport> {
  const db = env.DB
  const [projects, blobs] = await db.batch([
    db.prepare('SELECT id, name FROM projects WHERE owner_id = ?'),
    db.prepare('SELECT DISTINCT pb.hash, pb.project_id FROM project_blobs pb JOIN projects p ON p.id = pb.project_id WHERE p.owner_id = ?'),
  ].map(s => s.bind(userId)))
  const projectNames = new Map((projects.results as { id: string; name: string }[]).map(p => [p.id, p.name]))
  const blobOwner = new Map<string, string>()
  for (const r of blobs.results as { hash: string; project_id: string }[]) if (!blobOwner.has(r.hash)) blobOwner.set(r.hash, r.project_id)

  const cats = new Map<string, { bytes: number; objects: number }>()
  const perProject = new Map<string, number>()
  const add = (cat: string, size: number, projectId?: string) => {
    const e = cats.get(cat) ?? { bytes: 0, objects: 0 }
    e.bytes += size
    e.objects += 1
    cats.set(cat, e)
    if (projectId) perProject.set(projectId, (perProject.get(projectId) ?? 0) + size)
  }

  let cursor: string | undefined
  let truncated = false
  for (let page = 0; ; page++) {
    if (page >= MAX_LIST_PAGES) {
      truncated = true
      break
    }
    const res = await env.BLOBS.list({ cursor, limit: 1000 })
    for (const o of res.objects) {
      const parts = o.key.split('/')
      const top = parts[0]
      if (top === 'blobs') {
        const owner = blobOwner.get((parts[1] ?? '') + (parts[2] ?? ''))
        if (owner) add('blobs', o.size, owner)
        // blobs no longer referenced by any of the user's projects are not counted as the user's
        else add('unreferenced', o.size)
      } else if (top === 'docs' || top === 'history' || top === 'output') {
        const pid = parts[1]
        if (pid && projectNames.has(pid)) add(top, o.size, pid)
        else add('unreferenced', o.size)
      } else if (top === 'templates') add('templates', o.size)
      else add('other', o.size)
    }
    if (!res.truncated) break
    cursor = res.cursor
  }

  let d1Bytes: number | null = null
  try {
    const r = await db.prepare('SELECT 1').run()
    d1Bytes = (r.meta as { size_after?: number }).size_after ?? null
  } catch {
    d1Bytes = null
  }

  const order = ['blobs', 'docs', 'history', 'output', 'templates', 'other', 'unreferenced']
  const categories = order
    .filter(k => cats.has(k))
    .map(k => ({ key: k, label: k === 'unreferenced' ? 'Unreferenced (deleted projects / orphaned blobs)' : CATEGORY_LABELS[k], ...cats.get(k)! }))
  const mine = categories.filter(c => c.key !== 'unreferenced')
  return {
    computedAt: new Date().toISOString(),
    totalBytes: mine.reduce((s, c) => s + c.bytes, 0),
    objects: mine.reduce((s, c) => s + c.objects, 0),
    categories,
    projects: [...perProject]
      .map(([id, bytes]) => ({ id, name: projectNames.get(id) ?? id, bytes }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 10),
    d1Bytes,
    truncated,
  }
}

export async function getStorage(env: Env, userId: string, refresh = false): Promise<StorageReport & { cached: boolean }> {
  if (!refresh) {
    const row = await env.DB.prepare('SELECT json, computed_at FROM cloudleaf_storage_cache WHERE user_id = ?').bind(userId).first<{ json: string; computed_at: number }>()
    if (row && Date.now() - row.computed_at < STORAGE_CACHE_MS) return { ...(JSON.parse(row.json) as StorageReport), cached: true }
  }
  const report = await computeStorage(env, userId)
  await env.DB.prepare(
    `INSERT INTO cloudleaf_storage_cache (user_id, json, computed_at) VALUES (?1, ?2, ?3)
     ON CONFLICT (user_id) DO UPDATE SET json = excluded.json, computed_at = excluded.computed_at`,
  )
    .bind(userId, JSON.stringify(report), Date.now())
    .run()
  return { ...report, cached: false }
}

// ---------------------------------------------------------------------------
// Page payload

export const CLOUDLEAF_VERSION = '1.0.0'

export async function settingsPayload(c: C) {
  const env = c.env
  const [settings, row] = await Promise.all([getCloudleafSettings(env.DB, c.var.user.id), getUserRow(env.DB, c.var.user.id)])
  const models: Record<string, string> = {}
  for (const [k, v] of Object.entries(env as unknown as Record<string, unknown>)) {
    if (k.startsWith('AI_MODEL_') && typeof v === 'string' && v) models[k.slice('AI_MODEL_'.length).toLowerCase()] = v
  }
  return {
    settings,
    defaults: CL_DEFAULTS,
    spellCheckLanguage: row ? spellCheckLanguageOf(row) : 'en_US',
    info: {
      version: CLOUDLEAF_VERSION,
      texLiveImage: TEXLIVE_IMAGE,
      compilerIdleDefaultMs: envIdleMs(env),
      models,
      aiGateway: !!env.AI_GATEWAY_ID,
      // password mode signs out via /logout; isAdmin = may manage users (/admin/users)
      signOutUrl: authMode(env) === 'password' ? '/logout' : '/cdn-cgi/access/logout',
      accessProtected: authMode(env) === 'access' && !!env.ACCESS_AUD,
      authMode: authMode(env),
      isAdmin: authMode(env) === 'password' && !!(await env.DB.prepare('SELECT 1 AS x FROM auth_credentials WHERE user_id = ? AND is_admin = 1').bind(c.var.user.id).first()),
      sourceUrl: sourceUrl(env),
    },
  }
}
export type SettingsPayload = Awaited<ReturnType<typeof settingsPayload>>

// ---------------------------------------------------------------------------
// Routes

cloudleafSettingsApp.get('/settings', async c => {
  const row = await getUserRow(c.env.DB, c.var.user.id)
  if (!row) throw new ApiError(500)
  const [csrfToken, payload] = await Promise.all([getCsrfToken(c), settingsPayload(c)])
  return pages.renderCloudleafSettingsPage(c, {
    user: c.var.user,
    csrfToken,
    userSettings: buildUserSettings(row) as never,
    signUpDate: iso(row.sign_up_date) ?? undefined,
    cloudleaf: payload,
  })
})

cloudleafSettingsApp.get('/api/cloudleaf/settings', async c => c.json(await settingsPayload(c)))

cloudleafSettingsApp.post('/api/cloudleaf/settings', async c => {
  const patch = validatePatch(await jsonBody<Record<string, unknown>>(c))
  const settings = await saveCloudleafSettings(c.env.DB, c.var.user.id, patch)
  return c.json({ settings })
})

cloudleafSettingsApp.get('/api/cloudleaf/settings/usage', async c => {
  const userId = c.var.user.id
  const day = utcDay()
  const month = day.slice(0, 7)
  const SQL = `SELECT SUM(compiles) AS compiles, SUM(compile_ms) AS compile_ms, SUM(cold_starts) AS cold_starts, SUM(idle_ms) AS idle_ms
    FROM compile_usage WHERE user_id = ?1 AND day >= ?2 AND day <= ?3`
  const [t, m] = await c.env.DB.batch([c.env.DB.prepare(SQL).bind(userId, day, day), c.env.DB.prepare(SQL).bind(userId, `${month}-01`, `${month}-31`)])
  const today = compileBucket((t.results[0] ?? {}) as never)
  const thisMonth = compileBucket((m.results[0] ?? {}) as never)
  const prefs = await compilePrefsFor(c.env, userId)
  return c.json({ day, month, compile: { today, thisMonth }, idleMs: prefs.idleMs, pricing: CONTAINER_PRICING })
})

cloudleafSettingsApp.get('/api/cloudleaf/settings/storage', async c => {
  const refresh = c.req.query('refresh') === '1'
  return c.json(await getStorage(c.env, c.var.user.id, refresh))
})

cloudleafSettingsApp.get('/api/cloudleaf/settings/ai-providers', providerSettingsHandlers.get)
cloudleafSettingsApp.put('/api/cloudleaf/settings/ai-providers', providerSettingsHandlers.put)
cloudleafSettingsApp.post('/api/cloudleaf/settings/ai-providers/test', providerSettingsHandlers.test)

cloudleafSettingsApp.get('/api/cloudleaf/settings/github-links', async c => {
  let links: unknown[] = []
  try {
    const rs = await c.env.DB.prepare(
      `SELECT gl.project_id, p.name, gl.repo_full_name, gl.branch, gl.schedule, gl.status, gl.last_error, gl.last_pushed_at
       FROM gitsync_links gl JOIN projects p ON p.id = gl.project_id
       WHERE p.owner_id = ? AND p.deleted_at IS NULL ORDER BY p.name COLLATE NOCASE`,
    )
      .bind(c.var.user.id)
      .all<{ project_id: string; name: string; repo_full_name: string; branch: string; schedule: string; status: string; last_error: string | null; last_pushed_at: number | null }>()
    links = rs.results.map(r => ({
      projectId: r.project_id,
      projectName: r.name,
      repo: r.repo_full_name,
      branch: r.branch,
      schedule: r.schedule,
      status: r.status,
      lastError: r.last_error,
      lastPushedAt: iso(r.last_pushed_at),
    }))
  } catch {
    links = [] // gitsync tables absent
  }
  return c.json({ links })
})
