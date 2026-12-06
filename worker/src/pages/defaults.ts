/**
 * Single-user defaults for the ol-* meta tags (as rendered by Overleaf web's layout templates).
 * Values mirror Overleaf CE (services/web/config/settings.defaults.js,
 * ProjectController.mjs, UserSettingsHelper.mjs) unless noted "Cloudleaf".
 */
import type { Features, SplitTestVariants, UserSettings } from './types'
import { EDITABLE_FILENAMES, TEXT_EXTENSIONS, VALID_ROOT_DOC_EXTENSIONS } from './generated-data'

export const APP_NAME = 'Cloudleaf'

/** Must match frontend/web/app/src/infrastructure/PackageVersions.js */
export const PACKAGE_VERSIONS = { mathjax: '4.1.2', dictionaries: '0.0.3' } as const

export const MATHJAX_PATH = `/js/libs/mathjax-${PACKAGE_VERSIONS.mathjax}/tex-svg.js`
export const DICTIONARIES_ROOT = `/js/dictionaries/${PACKAGE_VERSIONS.dictionaries}/`

/** User model defaults (app/src/models/User.mjs `ace`) + UserSettingsHelper.buildUserSettings. */
export const DEFAULT_USER_SETTINGS: UserSettings = {
  mode: 'none',
  editorTheme: 'textmate',
  editorLightTheme: 'textmate',
  editorDarkTheme: 'overleaf_dark',
  overallTheme: 'system', // users signed up after 2026-03-02 default to 'system'
  fontSize: 12,
  fontFamily: 'lucida',
  lineHeight: 'normal',
  autoComplete: true,
  autoPairDelimiters: true,
  pdfViewer: 'pdfjs',
  syntaxValidation: true,
  previewTabs: false,
  mathPreview: true,
  breadcrumbs: false,
  editorTabs: true,
  nonBlinkingCursor: false,
  referencesSearchMode: 'advanced',
  darkModePdf: false,
  floatingMenu: true,
}

export const DEFAULT_COMPILE_TIMEOUT_S = 240

export function features(compileTimeout = DEFAULT_COMPILE_TIMEOUT_S): Features {
  return {
    collaborators: -1,
    versioning: true,
    dropbox: false,
    github: true,
    gitBridge: false,
    compileTimeout,
    compileGroup: 'standard',
    templates: true,
    references: true,
    referencesSearch: true,
    symbolPalette: true,
    trackChanges: true,
    mendeley: false,
    zotero: false,
    papers: false,
  }
}

/**
 * Template gallery categories (CEP: OVERLEAF_TEMPLATE_CATEGORIES + TEMPLATE_<KEY>_NAME/_DESCRIPTION,
 * modules/template-gallery/index.mjs). Category keys match the icons in /img/website-redesign/gallery/.
 * Templates store `category` as the url ("/templates/<key>"). Shown in the dashboard "New project →
 * More templates" menu, the gallery and the publish/edit forms.
 */
export const TEMPLATE_LINKS: { name: string; url: string; description: string }[] = [
  { name: 'Academic Journal', url: '/templates/academic-journal', description: 'Articles and papers for journals and conferences.' },
  { name: 'Report', url: '/templates/report', description: 'Reports and technical documentation.' },
  { name: 'Thesis', url: '/templates/thesis', description: 'Theses and dissertations.' },
  { name: 'Presentation', url: '/templates/presentation', description: 'Beamer slides and talks.' },
  { name: 'Poster', url: '/templates/poster', description: 'Conference and research posters.' },
  { name: 'Book', url: '/templates/book', description: 'Books and long documents.' },
  { name: 'CV', url: '/templates/cv', description: 'Curricula vitae and résumés.' },
  { name: 'Formal Letter', url: '/templates/formal-letter', description: 'Letters and cover letters.' },
  { name: 'Homework', url: '/templates/homework', description: 'Assignments, problem sets and lecture notes.' },
  { name: 'All templates', url: '/templates/all', description: '' },
]

/**
 * CE's Settings.splitTestOverrides plus the Cloudleaf-specific picks.
 * Every other flag is absent → frontend treats it as 'default'.
 */
export const DEFAULT_SPLIT_TEST_VARIANTS: SplitTestVariants = {
  // CE overrides (settings.defaults.js splitTestOverrides) — keep CE look
  'themed-modals': 'enabled',
  'overleaf-code': 'enabled',
  'editor-tabs': 'enabled',
  'writefull-toolbar-migration': 'enabled',
  // CE with OVERLEAF_HISTORY_RESTORE=true: "Restore this file/project to this version" in the history
  // view (worker/src/history routes revert_file + revert-project). 'history-ranges-support' stays off
  // (rangesSupportEnabled=false).
  'revert-file': 'enabled',
  'revert-project': 'enabled',
  // Cloudleaf
  'command-palette': 'enabled',
  'word-count-client': 'enabled',
}

/** getInitialTheme() from UserSettingsHelper.mjs */
export function initialTheme(overallTheme: string | undefined): 'light' | 'dark' | 'system' {
  switch (overallTheme) {
    case 'light-':
      return 'light'
    case 'system':
      return 'system'
    default:
      return 'dark'
  }
}

export const OVERALL_THEMES = [
  { name: 'Dark', val: '' },
  { name: 'Light', val: 'light-' },
  { name: 'System', val: 'system' },
]

export const EDITOR_THEMES = [
  { name: 'cobalt', dark: true },
  { name: 'dracula', dark: true },
  { name: 'eclipse', dark: false },
  { name: 'monokai', dark: true },
  { name: 'overleaf', dark: false },
  { name: 'overleaf_dark', dark: true },
  { name: 'textmate', dark: false },
]

export const LEGACY_EDITOR_THEMES = [
  { name: 'ambiance', dark: true },
  { name: 'chaos', dark: true },
  { name: 'chrome', dark: false },
  { name: 'clouds', dark: false },
  { name: 'clouds_midnight', dark: true },
  { name: 'crimson_editor', dark: false },
  { name: 'dawn', dark: false },
  { name: 'dreamweaver', dark: false },
  { name: 'github', dark: false },
  { name: 'gob', dark: true },
  { name: 'gruvbox', dark: true },
  { name: 'idle_fingers', dark: true },
  { name: 'iplastic', dark: false },
  { name: 'katzenmilch', dark: false },
  { name: 'kr_theme', dark: true },
  { name: 'kuroir', dark: false },
  { name: 'merbivore', dark: true },
  { name: 'merbivore_soft', dark: true },
  { name: 'mono_industrial', dark: true },
  { name: 'nord_dark', dark: true },
  { name: 'pastel_on_dark', dark: true },
  { name: 'solarized_dark', dark: true },
  { name: 'solarized_light', dark: false },
  { name: 'sqlserver', dark: false },
  { name: 'terminal', dark: true },
  { name: 'tomorrow', dark: false },
  { name: 'tomorrow_night', dark: true },
  { name: 'tomorrow_night_blue', dark: true },
  { name: 'tomorrow_night_bright', dark: true },
  { name: 'tomorrow_night_eighties', dark: true },
  { name: 'twilight', dark: true },
  { name: 'vibrant_ink', dark: true },
  { name: 'xcode', dark: false },
]

/**
 * Restrictions rendered as `ol-cannot-<x>` (boolean true) to hide auth UI that
 * makes no sense behind Cloudflare Access.
 */
export const USER_RESTRICTIONS = [
  'change-password',
  'add-secondary-email',
  'delete-own-account',
  'link-google-sso',
  'link-other-third-party-sso',
]

/** ol-ExposedSettings (ExpressLocals.mjs) for a single-user Cloudleaf instance. */
export function buildExposedSettings(siteUrl: string, adminEmail: string): Record<string, unknown> {
  return {
    isOverleaf: false,
    env: 'server-ce',
    appName: APP_NAME,
    adminEmail,
    dropboxAppName: APP_NAME,
    ieeeBrandId: 15,
    hasSamlBeta: undefined,
    hasAffiliationsFeature: false,
    hasSamlFeature: false,
    hasLinkUrlFeature: false,
    hasLinkedProjectFileFeature: false,
    hasLinkedProjectOutputFileFeature: false,
    siteUrl,
    emailConfirmationDisabled: true,
    maxEntitiesPerProject: 2000,
    maxUploadSize: 50 * 1024 * 1024,
    projectUploadTimeout: 120000,
    recaptchaDisabled: { invite: true, login: true, passwordReset: true, register: true, addEmail: true },
    textExtensions: TEXT_EXTENSIONS,
    editableFilenames: EDITABLE_FILENAMES,
    validRootDocExtensions: VALID_ROOT_DOC_EXTENSIONS,
    fileIgnorePattern:
      '**/{{__MACOSX,.git,.texpadtmp,.R,.venv,venv}{,/**},.!(latexmkrc),*.{dvi,aux,log,toc,out,pdfsync,synctex,synctex(busy),fdb_latexmk,fls,nlo,ind,glo,gls,glg,bbl,blg,doc,docx,gz,swp}}',
    enableSubscriptions: false,
    cookieDomain: undefined,
    templateLinks: TEMPLATE_LINKS,
    labsEnabled: false,
    wikiEnabled: false,
    templatesEnabled: true,
    githubSyncEnabled: true,
    githubUrl: 'https://github.com',
    githubTitle: 'GitHub',
    gitlabSyncEnabled: false,
    giteaSyncEnabled: false,
    nextcloudSyncEnabled: false,
    zoteroEnabled: false,
    enablePandocConversions: false,
    enableProjectInspection: false,
  }
}
