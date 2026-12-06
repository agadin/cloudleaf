// Cloudleaf build-time settings (replaces services/web/config/settings.defaults.js
// for the frontend build). Only `overleafModuleImports` is consumed, by
// frontend/macros/import-overleaf-module.macro.js. Every key referenced by the
// code must exist (an empty array is fine) or the build throws.
//
// Cloudleaf modules: every directory frontend/cloudleaf-modules/<name>/ with an
// `index.{cjs,js,mjs,json}` exporting `{ moduleImports: { <key>: [paths] } }`
// (paths relative to the module directory, or absolute) is appended to the
// matching keys below. Unknown keys are added too. See
// frontend/cloudleaf-modules/README.md.
const Path = require('node:path')
const fs = require('node:fs')

const WEB = Path.resolve(__dirname, '..')
const MODULES = Path.join(WEB, 'modules')
const CLOUDLEAF_MODULES = Path.resolve(WEB, '../cloudleaf-modules')

const m = p => Path.join(MODULES, p)

/** @type {Record<string, string[]>} */
const overleafModuleImports = {
  // dropped upstream modules → empty arrays
  createFileModes: [], // zotero
  devToolbar: [],
  dsNavLibraryLink: [],
  trashPageTabs: [],
  adminUserLibrary: [],
  gitBridge: [],
  publishModalDropdownButton: [],
  publishModalToolbarButton: [],
  tprFileViewInfo: [], // zotero
  tprFileViewRefreshError: [], // zotero
  tprFileViewRefreshButton: [], // zotero
  tprFileViewNotOriginalImporter: [], // zotero
  contactUsModal: [],
  sourceEditorExtensions: [
    m('bib-editor/frontend/js/extensions/bib-editor-extension.ts'),
  ],
  sourceEditorVisualExtensions: [],
  sourceEditorComponents: [],
  pdfLogEntryHeaderActionComponents: [],
  pdfLogEntryComponents: [],
  pdfLogEntriesComponents: [],
  pdfPreviewPromotions: [],
  diagnosticActions: [],
  sourceEditorCompletionSources: [],
  sourceEditorSymbolPalette: [
    m('symbol-palette/frontend/components/symbol-palette'),
  ],
  sourceEditorToolbarStartButtons: [],
  sourceEditorToolbarButtonGroups: [],
  sourceEditorToolbarComponents: [],
  sourceEditorToolbarEndButtons: [],
  rootContextProviders: [
    // nextcloud-project-activity dropped
    m('bib-editor/frontend/js/context/bib-editor-provider.tsx'),
  ],
  mainEditorLayoutModals: [
    m(
      'reference-picker/frontend/js/components/reference-picker-controller.tsx'
    ),
    m(
      'selected-word-count/frontend/components/selected-word-count-controller.tsx'
    ),
  ],
  mainEditorLayoutPanels: [],
  pythonRunner: [], // python-runner dropped
  langFeedbackLinkingWidgets: [],
  labsExperiments: [],
  integrationLinkingWidgets: [
    m('git-sync/github/frontend/js/components/github-sync-widget.tsx'),
  ],
  referenceLinkingWidgets: [], // zotero
  importProjectFromGithubModalWrapper: [
    m(
      'git-sync/github/frontend/js/components/import-from-github-modal-wrapper.tsx'
    ),
  ],
  importProjectFromGithubMenu: [
    m('git-sync/github/frontend/js/components/import-from-github-menu.tsx'),
  ],
  importProjectFromGitLabModalWrapper: [],
  importProjectFromGitLabMenu: [],
  importProjectFromGiteaModalWrapper: [],
  importProjectFromGiteaMenu: [],
  importProjectFromNextcloudModalWrapper: [],
  importProjectFromNextcloudMenu: [],
  editorLeftMenuSync: [],
  editorLeftMenuManageTemplate: [],
  menubarExtraComponents: [
    m(
      'template-gallery/frontend/js/features/template/components/menubar-manage-template'
    ),
  ],
  insertMenuSections: [],
  oauth2Server: [], // git-bridge dropped
  managedGroupSubscriptionEnrollmentNotification: [],
  managedGroupEnrollmentInvite: [],
  ssoCertificateInfo: [],
  domainVerificationLabel: [],
  domainVerificationToken: [],
  v1ImportDataScreen: [],
  snapshotUtils: [],
  visualEditorProviders: [
    m('bib-editor/frontend/js/bib-editor-visual-provider.ts'),
  ],
  usGovBanner: [],
  rollingBuildsUpdatedAlert: [],
  offlineModeToolbarButtons: [],
  settingsEntries: [],
  autoCompleteExtensions: [
    m('reference-picker/frontend/js/extensions/reference-picker-keybinding.ts'),
  ],
  sectionTitleGenerators: [],
  toastGenerators: [
    Path.join(WEB, 'frontend/js/features/pdf-preview/components/synctex-toasts'),
  ],
  editorSidebarComponents: [
    m('full-project-search/frontend/js/components/full-project-search.tsx'),
  ],
  fileTreeToolbarComponents: [
    m(
      'full-project-search/frontend/js/components/full-project-search-button.tsx'
    ),
  ],
  fullProjectSearchPanel: [
    m('full-project-search/frontend/js/components/full-project-search.tsx'),
  ],
  integrationPanelComponents: [
    m('git-sync/github/frontend/js/components/github-integration-card.tsx'),
  ],
  referenceSearchSetting: [],
  settingsModalEditorTabSections: [],
  settingsModalSpellcheckSections: [],
  editorFloatingMenuActions: [],
  errorLogsComponents: [],
  referenceIndices: [
    m(
      'reference-picker/frontend/js/reference-index/advanced-reference-index.ts'
    ),
  ],
  railEntries: [], // project-inspection dropped
  railPopovers: [],
  railActions: [],
  railModals: [],
}

/** Discover frontend/cloudleaf-modules/<name>/index.* and merge their moduleImports. */
function loadCloudleafModules() {
  const loaded = []
  if (!fs.existsSync(CLOUDLEAF_MODULES)) return loaded
  const names = fs
    .readdirSync(CLOUDLEAF_MODULES, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .sort()
  for (const name of names) {
    const dir = Path.join(CLOUDLEAF_MODULES, name)
    const index = ['index.cjs', 'index.js', 'index.mjs', 'index.json']
      .map(f => Path.join(dir, f))
      .find(f => fs.existsSync(f))
    if (!index) continue
    let mod = require(index)
    if (mod && mod.__esModule && mod.default) mod = mod.default
    else if (mod && mod.default && !mod.moduleImports) mod = mod.default
    const imports = (mod && mod.moduleImports) || {}
    for (const [key, paths] of Object.entries(imports)) {
      if (!Array.isArray(paths)) {
        throw new Error(
          `cloudleaf module ${name}: moduleImports.${key} must be an array`
        )
      }
      overleafModuleImports[key] = (overleafModuleImports[key] || []).concat(
        paths.map(p => (Path.isAbsolute(p) ? p : Path.resolve(dir, p)))
      )
    }
    loaded.push(name)
  }
  return loaded
}

const cloudleafModules = loadCloudleafModules()

module.exports = {
  overleafModuleImports,
  cloudleafModules,
}
