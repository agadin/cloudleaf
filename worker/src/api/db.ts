/** D1 row types and user-level helpers. */
import type { SessionUser } from '../contracts'

export interface UserRow {
  id: string
  email: string
  first_name: string
  last_name: string
  role: string
  institution: string
  is_admin: number
  sign_up_date: number
  last_logged_in: number | null
  ace_json: string
  flags_json: string
}

export interface ProjectRow {
  id: string
  name: string
  owner_id: string
  description: string
  compiler: string
  image_name: string | null
  spell_check_language: string
  png2pdf: number
  reference_format: string | null
  root_doc_id: string | null
  main_bibliography_doc_id: string | null
  public_access_level: string
  token_read_only: string | null
  token_read_write: string | null
  token_read_write_prefix: string | null
  track_changes_json: string | null
  version: number
  history_version: number
  created: number
  last_updated: number
  last_updated_by: string | null
  last_opened: number | null
  deleted_at: number | null
}

export interface EntityRow {
  id: string
  project_id: string
  type: 'doc' | 'file' | 'folder'
  name: string
  parent_id: string | null
  hash: string | null
  size: number | null
  created: number
  linked_file_data_json: string | null
  deleted: number
  deleted_at: number | null
}

export const iso = (ms: number | null | undefined) => (ms == null ? null : new Date(ms).toISOString())

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (s == null || s === '') return fallback
  try {
    return JSON.parse(s) as T
  } catch {
    return fallback
  }
}

export async function getUserRow(db: D1Database, id: string): Promise<UserRow | null> {
  return db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<UserRow>()
}

export const toSessionUser = (u: UserRow): SessionUser => ({
  id: u.id,
  email: u.email,
  firstName: u.first_name,
  lastName: u.last_name,
})

/** UserInfoController.formatPersonalInfo */
export const personalInfo = (u: Pick<UserRow, 'id' | 'email' | 'first_name' | 'last_name'> | SessionUser) =>
  'firstName' in u
    ? { id: u.id, email: u.email, first_name: u.firstName, last_name: u.lastName }
    : { id: u.id, email: u.email, first_name: u.first_name, last_name: u.last_name }

export async function getUsersByIds(db: D1Database, ids: Iterable<string>): Promise<Map<string, UserRow>> {
  const list = [...new Set(ids)].filter(Boolean)
  const out = new Map<string, UserRow>()
  if (list.length === 0) return out
  for (let i = 0; i < list.length; i += 50) {
    const chunk = list.slice(i, i + 50)
    const rs = await db
      .prepare(`SELECT * FROM users WHERE id IN (${chunk.map(() => '?').join(',')})`)
      .bind(...chunk)
      .all<UserRow>()
    for (const r of rs.results) out.set(r.id, r)
  }
  return out
}

/** Single-user install: every feature on (`collaborators:-1` = unlimited). Used for ol-user.features and project.features. */
export const USER_FEATURES = {
  collaborators: -1,
  versioning: true,
  dropbox: false,
  github: true,
  gitBridge: false,
  compileTimeout: 240,
  compileGroup: 'standard',
  templates: true,
  references: true,
  referencesSearch: true,
  mendeley: false,
  zotero: false,
  papers: false,
  trackChanges: true,
  symbolPalette: true,
}

export const PROJECT_FEATURES = {
  collaborators: -1,
  versioning: true,
  dropbox: false,
  compileTimeout: USER_FEATURES.compileTimeout,
  compileGroup: 'standard',
  templates: true,
  references: true,
  referencesSearch: true,
  mendeley: false,
  trackChanges: true,
  trackChangesVisible: true,
  symbolPalette: true,
}

/** User.ace defaults (models/User.mjs). */
export const ACE_DEFAULTS: Record<string, unknown> = {
  mode: 'none',
  theme: 'textmate',
  lightTheme: 'textmate',
  darkTheme: 'overleaf_dark',
  fontSize: 12,
  autoComplete: true,
  autoPairDelimiters: true,
  spellCheckLanguage: 'en_US',
  pdfViewer: 'pdfjs',
  previewTabs: false,
  mathPreview: true,
  breadcrumbs: false,
  editorTabs: true,
  nonBlinkingCursor: false,
  referencesSearchMode: 'advanced',
  darkModePdf: false,
  floatingMenu: true,
}

/** UserSettingsHelper.buildUserSettings → ol-userSettings */
export function buildUserSettings(u: UserRow) {
  const ace = { ...ACE_DEFAULTS, ...parseJson<Record<string, any>>(u.ace_json, {}) }
  return {
    mode: ace.mode,
    editorTheme: ace.theme,
    editorLightTheme: ace.lightTheme,
    editorDarkTheme: ace.darkTheme,
    fontSize: ace.fontSize,
    autoComplete: ace.autoComplete,
    autoPairDelimiters: ace.autoPairDelimiters,
    pdfViewer: ace.pdfViewer,
    syntaxValidation: ace.syntaxValidation,
    previewTabs: ace.previewTabs ?? false,
    fontFamily: ace.fontFamily || 'lucida',
    lineHeight: ace.lineHeight || 'normal',
    overallTheme: ace.overallTheme ?? 'system',
    mathPreview: ace.mathPreview,
    breadcrumbs: ace.breadcrumbs,
    editorTabs: ace.editorTabs ?? true,
    nonBlinkingCursor: ace.nonBlinkingCursor ?? false,
    referencesSearchMode: ace.referencesSearchMode,
    darkModePdf: ace.darkModePdf ?? false,
    floatingMenu: ace.floatingMenu ?? true,
    zotero: ace.zotero,
    mendeley: ace.mendeley,
    papers: ace.papers,
  }
}

export const spellCheckLanguageOf = (u: UserRow) =>
  (parseJson<Record<string, any>>(u.ace_json, {}).spellCheckLanguage as string | undefined) ?? 'en_US'

/** Rich `ol-user` object for the editor (ProjectController.mjs:1117-1150). */
export function buildEditorUser(u: UserRow) {
  const flags = parseJson<Record<string, any>>(u.flags_json, {})
  return {
    id: u.id,
    email: u.email,
    first_name: u.first_name,
    last_name: u.last_name,
    referal_id: u.id,
    signUpDate: iso(u.sign_up_date),
    allowedFreeTrial: false,
    hasPaidSubscription: false,
    featureSwitches: flags.featureSwitches ?? {},
    features: USER_FEATURES,
    featureUsage: {},
    refProviders: {},
    writefull: { autoCreatedAccount: false },
    alphaProgram: false,
    betaProgram: false,
    labsProgram: false,
    inactiveTutorials: [] as string[],
    isAdmin: !!u.is_admin,
    planCode: 'personal',
  }
}

export async function learnedWords(db: D1Database, userId: string): Promise<string[]> {
  const rs = await db.prepare('SELECT word FROM spelling_words WHERE user_id = ? ORDER BY word').bind(userId).all<{ word: string }>()
  return rs.results.map(r => r.word)
}
