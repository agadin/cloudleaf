/**
 * Data shapes for the HTML shell renderers in ./index.ts.
 * The api page routes fill these from D1 and calls the renderers from its page routes.
 *
 * Every shell carries the global `ol-*` meta tags (as Overleaf web renders them) plus the
 * page-specific ones. Anything optional falls back to the single-user defaults
 * in ./defaults.ts.
 */
import type { SessionUser } from '../contracts'

// ---------- Overleaf frontend types (mirrors services/web/types/*) ----------

export type OverallTheme = '' | 'light-' | 'system'

/** services/web/types/user-settings.ts */
export interface UserSettings {
  pdfViewer: 'pdfjs' | 'native'
  autoComplete: boolean
  autoPairDelimiters: boolean
  syntaxValidation: boolean
  previewTabs: boolean
  editorTheme: string
  editorLightTheme: string
  editorDarkTheme: string
  overallTheme: OverallTheme
  mode: 'none' | 'default' | 'vim' | 'emacs'
  fontSize: number
  fontFamily: string // 'lucida' | 'monaco' | 'menlo' | 'source-code-pro' | 'dejavu-sans-mono' | ...
  lineHeight: string // 'compact' | 'normal' | 'wide'
  mathPreview: boolean
  referencesSearchMode: 'advanced' | 'simple'
  breadcrumbs: boolean
  editorTabs: boolean
  nonBlinkingCursor: boolean
  darkModePdf: boolean
  floatingMenu: boolean
  zotero?: RefProviderSettings
  mendeley?: RefProviderSettings
  papers?: RefProviderSettings
}

export interface RefProviderSettings {
  enabled: boolean
  disablePersonalLibrary: boolean
  groups: { id: string }[]
}

/** services/web/types/user.ts Features */
export interface Features {
  collaborators?: number
  compileGroup?: 'standard' | 'priority'
  compileTimeout?: number // seconds
  dropbox?: boolean
  gitBridge?: boolean
  github?: boolean
  mendeley?: boolean
  papers?: boolean
  references?: boolean
  referencesSearch?: boolean
  symbolPalette?: boolean
  templates?: boolean
  trackChanges?: boolean
  versioning?: boolean
  zotero?: boolean
}

/** Tag as stored/returned by the tags API (services/web/app/src/Features/Tags/types.d.ts) */
export interface Tag {
  _id: string
  user_id: string
  name: string
  color?: string
  project_ids?: string[]
}

export interface UserRef {
  id: string
  email: string
  firstName: string
  lastName: string
}

/** One row of `POST /api/project` (services/web/types/project/dashboard/api.d.ts ProjectApi) */
export interface DashboardProject {
  id: string
  name: string
  owner?: UserRef
  lastUpdated: string // ISO
  lastUpdatedBy: UserRef | null
  archived: boolean
  trashed: boolean
  accessLevel: 'owner' | 'readWrite' | 'readOnly' | 'readAndWrite' | 'review'
  source: 'owner' | 'invite' | 'token'
}

export interface UserEmail {
  email: string
  default: boolean
  confirmedAt?: string
}

export type SplitTestVariants = Record<string, string>

// ---------- Renderer inputs ----------

/** Common to every page. */
export interface BasePageData {
  user: SessionUser
  /** Sent back by the frontend as `X-Csrf-Token` / `X-CSRF-TOKEN`; the api issues + verifies it. */
  csrfToken: string
  /** Stored user settings; missing keys get Overleaf defaults (defaults.ts DEFAULT_USER_SETTINGS). */
  userSettings?: Partial<UserSettings>
  /** Merged over DEFAULT_SPLIT_TEST_VARIANTS. */
  splitTestVariants?: SplitTestVariants
  /** Merged over the default ol-ExposedSettings (defaults.ts buildExposedSettings). */
  exposedSettings?: Record<string, unknown>
  /** ISO sign-up date for ol-user (optional). */
  signUpDate?: string
}

export interface ProjectListPageData extends BasePageData {
  /** Same shape as `POST /api/project` → `{totalSize, projects}` for sort lastUpdated desc. */
  projects: DashboardProject[]
  totalSize?: number
  tags: Tag[]
  /** Path the dashboard was loaded at (e.g. "/project", "/project/trashed"). Default "/project". */
  currentUrl?: string
  userEmails?: UserEmail[]
}

export interface EditorPageData extends BasePageData {
  projectId: string
  projectName: string
  /** User dictionary words (ol-learnedWords). */
  learnedWords?: string[]
  /** Tags containing this project. */
  projectTags?: Tag[]
  /** '' (default), 'detacher' (/Project/:id/detacher) or 'detached' (/Project/:id/detached → PDF-only window). */
  detachRole?: '' | 'detacher' | 'detached'
  /** Compile timeout (seconds) shown in the compile UI; default 240. */
  compileTimeout?: number
  /** TeX Live images available for switching; default []. */
  imageNames?: { imageName: string; imageDesc: string }[]
  /** Default 'pdflatex'. */
  defaultLatexCompiler?: string
  /** socket.io endpoint override; default same-origin /socket.io. */
  wsUrl?: string
  /** Show the Cloudleaf AI UI (ol-showAiFeatures); default false. */
  showAiFeatures?: boolean
  /** Owner/admin may manage templates (ol-showTemplatesServerPro); default true. */
  showTemplatesManager?: boolean
  /** When true, ol-preventCompileOnLoad is set. */
  preventCompileOnLoad?: boolean
  /** Settings → Compiler defaults for the per-project Draft / Stop-on-first-error toggles (ol-cloudleafCompileDefaults). */
  cloudleafCompileDefaults?: { draft: boolean; stopOnFirstError: boolean }
  /** Sharing: auth mode + whether the user is the password-mode instance admin (ol-cloudleafSharing). */
  cloudleafSharing?: { authMode: 'access' | 'password'; isInstanceAdmin: boolean }
}

export interface SettingsPageData extends BasePageData {
  /** Flash messages after a git-sync OAuth round-trip. */
  projectSyncSuccessMessage?: string
  projectSyncErrorMessage?: string
  /** ol-github (git-sync module status shown on the card), passed through as JSON. */
  github?: unknown
}

/** GET /settings — Cloudleaf settings view (worker/src/api/routes/cloudleaf-settings.ts). */
export interface CloudleafSettingsPageData extends BasePageData {
  /** `GET /api/cloudleaf/settings` payload, rendered as `ol-cloudleafSettings` (saves a round-trip). */
  cloudleaf: unknown
}

export interface TokenAccessPageData extends BasePageData {
  /** `/read/:token/grant` or `/:token/grant` */
  postUrl: string
}

export interface TemplateGalleryPageData extends BasePageData {
  /** Category key ("academic-journal", "all", …); omitted on the /templates landing page. */
  category?: string
  /** Page title (also the og:title the tagged gallery header shows). Default "Templates". */
  title?: string
}

/** GET /project/new/template/:id — "Opening template…" page that auto-POSTs /project/new/template. */
export interface OpenTemplatePageData {
  csrfToken: string
  templateId: string
  templateVersionId: string
  templateName: string
  compiler?: string
  imageName?: string
  mainFile?: string
  language?: string
}

export interface TemplatePageData extends BasePageData {
  /** Template object as the template-gallery module serves it (modules/template-gallery/types). */
  template: unknown
  isTemplatesManager?: boolean
}

export interface ErrorPageData {
  status: 400 | 403 | 404 | 500 | 503
  /** Defaults per status ("Not found" / "Something went wrong"). */
  title?: string
  message?: string
  /** When given, the full global meta set is rendered (navbar etc. work). */
  user?: SessionUser
  csrfToken?: string
}
