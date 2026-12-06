/**
 * HTML shell renderers for the Overleaf React frontend.
 *
 * Each renderer returns the page Overleaf's pug template would produce: the
 * global + page-specific `ol-*` meta tags (as Overleaf web renders them), the page root
 * element, and the CSS/JS of the webpack entrypoint from frontend/dist/manifest.json
 * (fetched from the ASSETS binding at runtime, see ./manifest.ts).
 *
 * Callers (worker/src/api page routes) pass a Hono context and the page data
 * (./types.ts). Single-user defaults live in ./defaults.ts.
 */
import type { AppContext } from '../contracts'
import {
  APP_NAME,
  DEFAULT_SPLIT_TEST_VARIANTS,
  DEFAULT_USER_SETTINGS,
  DICTIONARIES_ROOT,
  EDITOR_THEMES,
  LEGACY_EDITOR_THEMES,
  MATHJAX_PATH,
  OVERALL_THEMES,
  USER_RESTRICTIONS,
  buildExposedSettings,
  features,
  initialTheme,
} from './defaults'
import { LANGUAGES } from './generated-data'
import { sourceUrl } from '../auth/mode'
import { type Meta, escapeHtml, htmlResponse, meta, renderShell, thinFooter } from './html'
import { type WebpackManifest, loadManifest } from './manifest'
import type {
  BasePageData,
  CloudleafSettingsPageData,
  EditorPageData,
  ErrorPageData,
  OpenTemplatePageData,
  ProjectListPageData,
  SettingsPageData,
  TemplateGalleryPageData,
  TemplatePageData,
  TokenAccessPageData,
  UserSettings,
} from './types'

export type * from './types'
export { setManifestForTesting, loadManifest } from './manifest'

type PageCtx = Pick<AppContext, 'env'> & { req: { path: string } }

function userSettings(data: BasePageData): UserSettings {
  return { ...DEFAULT_USER_SETTINGS, ...(data.userSettings ?? {}) }
}

/** layout-base.pug + layout-react.pug metas. */
function globalMetas(c: PageCtx, data: BasePageData, currentUrl: string): Meta[] {
  const { user } = data
  const exposed = {
    ...buildExposedSettings(c.env.APP_ORIGIN || 'https://localhost', user.email),
    ...(data.exposedSettings ?? {}),
  }
  return [
    meta.str('ol-csrfToken', data.csrfToken),
    meta.str('ol-baseAssetPath', '/'),
    meta.str('ol-mathJaxPath', MATHJAX_PATH),
    meta.str('ol-dictionariesRoot', DICTIONARIES_ROOT),
    meta.str('ol-usersEmail', user.email),
    meta.json('ol-ab', {}),
    meta.str('ol-user_id', user.id),
    meta.json('ol-i18n', { currentLangCode: 'en' }),
    meta.json('ol-ExposedSettings', exposed),
    meta.json('ol-splitTestVariants', { ...DEFAULT_SPLIT_TEST_VARIANTS, ...(data.splitTestVariants ?? {}) }),
    meta.json('ol-splitTestInfo', {}),
    meta.bool('ol-isManagedAccount', false),
    ...USER_RESTRICTIONS.map(r => meta.bool(`ol-cannot-${r}`, true)),
    meta.json('ol-navbar', {
      title: APP_NAME,
      canDisplayAdminMenu: false,
      canDisplayAdminRedirect: false,
      canDisplayProjectUrlLookup: false,
      canDisplaySplitTestMenu: false,
      canDisplaySurveyMenu: false,
      canDisplayScriptLogMenu: false,
      canDisplayInstanceStats: false,
      enableUpgradeButton: false,
      suppressNavbarRight: false,
      suppressNavContentLinks: false,
      showSubscriptionLink: false,
      showSignUpLink: false,
      currentUrl,
      sessionUser: { email: user.email },
      items: [],
    }),
    // AGPL-3.0 §13: link to the Corresponding Source (Settings → About)
    meta.str('ol-cloudleafSourceUrl', sourceUrl(c.env)),
    meta.json('ol-footer', {
      showThinFooter: true,
      // Cloudleaf branding: no "Powered by Overleaf" and no attribution text.
      showPoweredBy: false,
      translatedLanguages: { en: 'English' },
      leftItems: [],
      rightItems: [],
    }),
  ]
}

function olUserBasic(data: BasePageData, compileTimeout?: number) {
  const { user } = data
  return {
    id: user.id,
    email: user.email,
    first_name: user.firstName,
    last_name: user.lastName,
    signUpDate: data.signUpDate,
    isAdmin: false,
    allowedFreeTrial: false,
    hasPaidSubscription: false,
    alphaProgram: false,
    betaProgram: false,
    labsProgram: false,
    features: features(compileTimeout),
    refProviders: {},
  }
}

async function manifestOf(c: PageCtx): Promise<WebpackManifest> {
  return loadManifest(c.env.ASSETS)
}

// ---------------------------------------------------------------------------
// /project (and /project/{owned,shared,archived,trashed,untagged}, /project/tags/:tag)

export async function renderProjectListPage(c: PageCtx, data: ProjectListPageData): Promise<Response> {
  const manifest = await manifestOf(c)
  const settings = userSettings(data)
  const currentUrl = data.currentUrl ?? '/project'
  const metas: Meta[] = [
    ...globalMetas(c, data, currentUrl),
    meta.json('ol-usersBestSubscription', undefined),
    meta.json('ol-notifications', []),
    meta.json('ol-notificationsInstitution', []),
    meta.json('ol-userEmails', data.userEmails ?? [{ email: data.user.email, default: true, confirmedAt: data.signUpDate ?? new Date(0).toISOString() }]),
    meta.json('ol-allInReconfirmNotificationPeriods', []),
    meta.json('ol-user', olUserBasic(data)),
    meta.json('ol-userAffiliations', []),
    meta.str('ol-reconfirmedViaSAML', undefined),
    meta.json('ol-survey', undefined),
    meta.json('ol-tags', data.tags),
    meta.json('ol-portalTemplates', []),
    meta.json('ol-userSettings', settings),
    meta.json('ol-overallThemes', OVERALL_THEMES),
    meta.json('ol-prefetchedProjectsBlob', { totalSize: data.totalSize ?? data.projects.length, projects: data.projects }),
    meta.str('ol-currentUrl', currentUrl),
    meta.bool('ol-showGroupsAndEnterpriseBanner', false),
    meta.str('ol-groupsAndEnterpriseBannerVariant', undefined),
    meta.bool('ol-showInrGeoBanner', false),
    meta.str('ol-recommendedCurrency', undefined),
    meta.bool('ol-showLATAMBanner', false),
    meta.json('ol-groupSubscriptionsPendingEnrollment', []),
    meta.bool('ol-hasIndividualPaidSubscription', false),
    meta.bool('ol-groupSsoSetupSuccess', false),
    meta.str('ol-joinedGroupName', undefined),
    meta.bool('ol-viaDomainCapture', false),
    meta.bool('ol-showUSGovBanner', false),
    meta.str('ol-usGovBannerVariant', undefined),
    meta.json('ol-inactiveTutorials', []),
  ]
  return htmlResponse(
    renderShell({
      manifest,
      entrypoint: 'pages/project-list',
      title: 'Your projects',
      bodyClasses: ['thin-footer', 'website-redesign', 'application-page'],
      initialTheme: initialTheme(settings.overallTheme),
      skipToContent: true,
      metas,
      body: '<div id="project-list-root"></div>',
    })
  )
}

// ---------------------------------------------------------------------------
// /project/:id  (+ /Project/:id/detacher, /Project/:id/detached)

export async function renderEditorPage(c: PageCtx, data: EditorPageData): Promise<Response> {
  const manifest = await manifestOf(c)
  const settings = userSettings(data)
  const compileTimeout = data.compileTimeout
  const detachRole = data.detachRole ?? ''
  const detached = detachRole === 'detached'
  const loadingTheme = initialTheme(settings.overallTheme)
  const metas: Meta[] = [
    ...globalMetas(c, data, `/project/${data.projectId}`),
    // project/editor/_meta.pug
    meta.str('ol-project_id', data.projectId),
    meta.str('ol-projectName', data.projectName),
    meta.bool('ol-canUseClsiCache', false),
    meta.bool('ol-canUsePng2Pdf', false),
    meta.json('ol-userSettings', settings),
    meta.json('ol-user', {
      ...olUserBasic(data, compileTimeout ?? undefined),
      referal_id: undefined,
      featureSwitches: {},
      featureUsage: {},
      writefull: { autoCreatedAccount: false },
      inactiveTutorials: [],
      planCode: 'personal',
    }),
    meta.json('ol-learnedWords', data.learnedWords ?? []),
    meta.bool('ol-anonymous', false),
    meta.json('ol-brandVariation', undefined),
    meta.bool('ol-isTokenMember', false),
    meta.bool('ol-isRestrictedTokenMember', false),
    meta.bool('ol-ownerHasSharingUpdates', false),
    meta.num('ol-maxDocLength', 2 * 1024 * 1024),
    meta.num('ol-maxReconnectGracefullyIntervalMs', 30000),
    meta.bool('ol-wikiEnabled', false),
    // Sharing: no 'link-sharing' — read/edit token links are not offered (hides LinkSharing in the Share modal)
    meta.json('ol-capabilities', ['chat']),
    meta.str('ol-gitBridgePublicBaseUrl', undefined),
    meta.bool('ol-gitBridgeEnabled', false),
    meta.str('ol-compilesUserContentDomain', undefined),
    meta.bool('ol-useShareJsHash', true),
    meta.str('ol-wsUrl', data.wsUrl),
    meta.json('ol-wsRetryHandshake', 5),
    meta.bool('ol-debugPdfDetach', false),
    meta.bool('ol-showSymbolPalette', true),
    meta.bool('ol-symbolPaletteAvailable', true),
    meta.bool('ol-showAiFeatures', data.showAiFeatures ?? false),
    meta.bool('ol-showAiFeaturesDisabled', false),
    meta.bool('ol-hasUnlimitedAi', false),
    meta.bool('ol-hasAiFreeTier', false),
    meta.str('ol-detachRole', detachRole),
    meta.str('ol-defaultLatexCompiler', data.defaultLatexCompiler ?? 'pdflatex'),
    meta.json('ol-imageNames', data.imageNames ?? []),
    meta.json('ol-languages', LANGUAGES),
    meta.json('ol-editorThemes', EDITOR_THEMES),
    meta.json('ol-legacyEditorThemes', LEGACY_EDITOR_THEMES),
    meta.bool('ol-showUpgradePrompt', false),
    meta.bool('ol-showSupport', false),
    meta.bool('ol-showTemplatesServerPro', data.showTemplatesManager ?? true),
    meta.bool('ol-hasTrackChangesFeature', true),
    // ol-otMigrationStage deliberately omitted (the ProjectDO keeps sharejs-text-ot)
    meta.json('ol-inactiveTutorials', []),
    meta.json('ol-projectTags', data.projectTags ?? []),
    meta.bool('ol-ro-mirror-on-client-no-local-storage', false),
    meta.bool('ol-isSaas', false),
    meta.bool('ol-shouldLoadHotjar', false),
    meta.bool('ol-customerIoEnabled', false),
    meta.json('ol-compileSettings', { compileTimeout: compileTimeout ?? features().compileTimeout }),
    meta.str('ol-loadingText', 'Loading'),
    meta.str('ol-translationIoNotLoaded', 'Could not connect to WebSocket server'),
    meta.str('ol-translationLoadErrorMessage', 'Could not load translations'),
    meta.str('ol-translationUnableToJoin', 'Could not connect to collaboration server'),
    meta.json('ol-overallThemes', OVERALL_THEMES),
  ]
  if (data.preventCompileOnLoad) metas.push(meta.bool('ol-preventCompileOnLoad', true))
  if (data.cloudleafCompileDefaults) metas.push(meta.json('ol-cloudleafCompileDefaults', data.cloudleafCompileDefaults))
  // Sharing: Share-modal hints (Access policy / admin-created accounts), read by share-project-modal/components/cloudleaf-sharing.tsx
  if (data.cloudleafSharing) metas.push(meta.json('ol-cloudleafSharing', data.cloudleafSharing))

  if (detached) {
    // project/ide-react-detached.pug
    return htmlResponse(
      renderShell({
        manifest,
        entrypoint: 'ide-detached',
        title: data.projectName,
        htmlClass: 'fixed-size-document',
        bodyClasses: ['thin-footer', 'application-page'],
        metas,
        viewport: false,
        body: '<div id="pdf-preview-detached-root"></div>',
      })
    )
  }

  // project/ide-react.pug
  const wsBase = data.wsUrl || '/socket.io'
  return htmlResponse(
    renderShell({
      manifest,
      entrypoint: 'pages/ide',
      title: data.projectName,
      htmlClass: 'fixed-size-document',
      bodyClasses: ['thin-footer', 'application-page'],
      metas,
      viewport: false,
      deferScripts: true,
      preScripts: [`${wsBase}/socket.io.js`],
      body: `<main id="ide-root"><div class="loading-screen loading-screen-init-${escapeHtml(loadingTheme)}"><div class="loading-screen-brand-container"><div class="loading-screen-brand" style="height: 20%"></div></div><h3 class="loading-screen-label">Loading<span class="loading-screen-ellip">.</span><span class="loading-screen-ellip">.</span><span class="loading-screen-ellip">.</span></h3></div></main>`,
    })
  )
}

// ---------------------------------------------------------------------------
// /user/settings

export async function renderSettingsPage(c: PageCtx, data: SettingsPageData): Promise<Response> {
  const manifest = await manifestOf(c)
  const base = olUserBasic(data)
  const metas: Meta[] = [
    ...globalMetas(c, data, '/user/settings'),
    meta.bool('ol-hasPassword', false),
    meta.bool('ol-shouldAllowEditingDetails', true),
    meta.json('ol-oauthProviders', {}),
    meta.json('ol-institutionLinked', undefined),
    meta.json('ol-samlError', undefined),
    meta.str('ol-institutionEmailNonCanonical', undefined),
    meta.str('ol-reconfirmedViaSAML', undefined),
    meta.str('ol-reconfirmationRemoveEmail', undefined),
    meta.str('ol-samlBeta', undefined),
    meta.str('ol-ssoErrorMessage', undefined),
    meta.json('ol-thirdPartyIds', {}),
    meta.json('ol-passwordStrengthOptions', {}),
    meta.bool('ol-isExternalAuthenticationSystemUsed', true),
    meta.json('ol-user', {
      id: base.id,
      isAdmin: false,
      email: base.email,
      allowedFreeTrial: false,
      first_name: base.first_name,
      last_name: base.last_name,
      alphaProgram: false,
      betaProgram: false,
      labsProgram: false,
      features: { dropbox: false, github: true, mendeley: false, zotero: false, papers: false, references: true },
      refProviders: { mendeley: false, zotero: false, papers: false },
    }),
    meta.bool('ol-showAiFeatures', false),
    meta.json('ol-labsExperiments', []),
    meta.json('ol-dropbox', undefined),
    meta.json('ol-github', data.github),
    meta.str('ol-projectSyncSuccessMessage', data.projectSyncSuccessMessage),
    meta.str('ol-projectSyncErrorMessage', data.projectSyncErrorMessage),
    meta.str('ol-referenceLinkingErrorMessage', undefined),
    meta.json('ol-personalAccessTokens', undefined),
    meta.num('ol-emailAddressLimit', 1),
    meta.str('ol-currentManagedUserAdminEmail', undefined),
    meta.bool('ol-gitBridgeEnabled', false),
    meta.bool('ol-isSaas', false),
    meta.json('ol-memberOfSSOEnabledGroups', []),
    meta.json('ol-capabilities', []),
  ]
  return htmlResponse(
    renderShell({
      manifest,
      entrypoint: 'pages/user/settings',
      title: 'Account settings',
      bodyClasses: ['thin-footer', 'website-redesign', 'application-page'],
      skipToContent: true,
      metas,
      body: `<div id="navbar-container"></div>\n<main class="content content-alt" id="main-content"><div id="settings-page-root"></div></main>\n${thinFooter()}`,
    })
  )
}

// ---------------------------------------------------------------------------
// /settings — Cloudleaf settings view (search + categories). Entry: frontend/web/frontend/js/pages/cloudleaf-settings.tsx

export async function renderCloudleafSettingsPage(c: PageCtx, data: CloudleafSettingsPageData): Promise<Response> {
  const manifest = await manifestOf(c)
  const settings = userSettings(data)
  const metas: Meta[] = [
    ...globalMetas(c, data, '/settings'),
    meta.json('ol-user', olUserBasic(data)),
    meta.json('ol-userSettings', settings),
    meta.json('ol-overallThemes', OVERALL_THEMES),
    meta.json('ol-editorThemes', EDITOR_THEMES),
    meta.json('ol-legacyEditorThemes', LEGACY_EDITOR_THEMES),
    meta.json('ol-languages', LANGUAGES),
    meta.json('ol-cloudleafSettings', data.cloudleaf),
  ]
  return htmlResponse(
    renderShell({
      manifest,
      entrypoint: 'pages/cloudleaf-settings',
      title: 'Settings',
      bodyClasses: ['website-redesign', 'application-page', 'cloudleaf-settings-page'],
      initialTheme: initialTheme(settings.overallTheme),
      skipToContent: true,
      metas,
      body: '<div id="cloudleaf-settings-root"></div>',
    })
  )
}

// ---------------------------------------------------------------------------
// /read/:token, /:token (legacy token access page; owner-only in Cloudleaf)

export async function renderTokenAccessPage(c: PageCtx, data: TokenAccessPageData): Promise<Response> {
  const manifest = await manifestOf(c)
  const metas: Meta[] = [
    ...globalMetas(c, data, c.req.path),
    meta.str('ol-postUrl', data.postUrl),
    meta.json('ol-user', olUserBasic(data)),
  ]
  return htmlResponse(
    renderShell({
      manifest,
      entrypoint: 'pages/token-access',
      bodyClasses: ['thin-footer', 'application-page'],
      metas,
      body: '<div id="navbar-container"></div>\n<div class="token-access-legacy-page" id="token-access-page"></div>',
    })
  )
}

// ---------------------------------------------------------------------------
// /templates[/:category], /template/:id (template-gallery module)

export async function renderTemplateGalleryPage(c: PageCtx, data: TemplateGalleryPageData): Promise<Response> {
  const manifest = await manifestOf(c)
  const metas: Meta[] = [...globalMetas(c, data, c.req.path), meta.str('ol-templateCategory', data.category)]
  return htmlResponse(
    renderShell({
      manifest,
      entrypoint: 'modules/template-gallery/pages/template-gallery',
      title: data.title ?? 'Templates',
      bodyClasses: ['thin-footer', 'website-redesign', 'application-page'],
      skipToContent: true,
      metas,
      body: '<div id="navbar-container"></div>\n<div id="template-gallery-root"></div>',
    })
  )
}

export async function renderTemplatePage(c: PageCtx, data: TemplatePageData): Promise<Response> {
  const manifest = await manifestOf(c)
  const metas: Meta[] = [
    ...globalMetas(c, data, c.req.path),
    meta.json('ol-template', data.template),
    meta.json('ol-languages', LANGUAGES),
    meta.bool('ol-userIsAdmin', false),
    meta.bool('ol-userIsTemplatesManager', data.isTemplatesManager ?? true),
  ]
  return htmlResponse(
    renderShell({
      manifest,
      entrypoint: 'modules/template-gallery/pages/template',
      title: 'Templates',
      bodyClasses: ['thin-footer', 'website-redesign', 'application-page'],
      metas,
      body: '<div id="template-root"></div>',
    })
  )
}

/**
 * /project/new/template/:id (project/editor/new_from_template.pug): loading screen + a form that
 * POSTs /project/new/template straight away (plain form post with `_csrf`; the server redirects
 * to the new project).
 */
export async function renderOpenTemplatePage(c: PageCtx, data: OpenTemplatePageData): Promise<Response> {
  const fields: [string, string | undefined][] = [
    ['_csrf', data.csrfToken],
    ['templateId', data.templateId],
    ['templateVersionId', data.templateVersionId],
    ['templateName', data.templateName],
    ['compiler', data.compiler],
    ['imageName', data.imageName],
    ['mainFile', data.mainFile],
    ['language', data.language],
  ]
  const inputs = fields
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([n, v]) => `<input type="hidden" name="${n}" value="${escapeHtml(v!)}">`)
    .join('')
  const body = `<div class="editor full-size"><div class="loading-screen"><div class="loading-screen-brand-container"><div class="loading-screen-brand" style="height: 20%;"></div></div>
<h3 class="loading-screen-label">Opening template<span class="loading-screen-ellip">.</span><span class="loading-screen-ellip">.</span><span class="loading-screen-ellip">.</span></h3></div></div>
<form id="open-template-form" method="POST" action="/project/new/template">${inputs}<noscript><button type="submit" class="btn btn-primary">Open template</button></noscript></form>
<script>document.getElementById('open-template-form').submit()</script>`
  let manifest: WebpackManifest | null = null
  try {
    manifest = await manifestOf(c)
  } catch {
    manifest = null
  }
  if (!manifest) {
    return htmlResponse(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Opening template - ${APP_NAME}</title></head><body>${body}</body></html>`)
  }
  return htmlResponse(
    renderShell({
      manifest,
      entrypoint: 'marketing',
      title: 'Opening template',
      bodyClasses: ['website-redesign'],
      metas: [meta.str('ol-baseAssetPath', '/'), meta.json('ol-i18n', { currentLangCode: 'en' })],
      body,
    })
  )
}

// ---------------------------------------------------------------------------
// Error pages (general/404.pug, general/500.pug) — marketing entrypoint (bootstrap JS + main CSS)

export async function renderErrorPage(c: PageCtx, data: ErrorPageData): Promise<Response> {
  const notFound = data.status === 404
  const title = data.title ?? (notFound ? 'Not found' : 'Something went wrong')
  const message =
    data.message ??
    (notFound ? 'Sorry, we can’t find the page you are looking for.' : 'Something went wrong, sorry. Please try again.')
  const body = `<main class="content" id="main-content"><div class="container"><div class="error-container"><div class="error-details">
<h1 class="error-status">${escapeHtml(title)}</h1>
<p class="error-description">${escapeHtml(message)}</p>
<p class="error-actions"><a class="error-btn" href="/project">Home</a></p>
</div></div></div></main>`
  let manifest: WebpackManifest
  try {
    manifest = await manifestOf(c)
  } catch {
    // assets unavailable: plain fallback
    return htmlResponse(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)} - ${APP_NAME}</title></head><body>${body}</body></html>`, data.status)
  }
  return htmlResponse(
    renderShell({
      manifest,
      entrypoint: 'marketing',
      title,
      bodyClasses: ['thin-footer', 'website-redesign'],
      metas: data.user
        ? globalMetas(c, { user: data.user, csrfToken: data.csrfToken ?? '' }, c.req.path)
        : [
            meta.str('ol-baseAssetPath', '/'),
            meta.json('ol-i18n', { currentLangCode: 'en' }),
            meta.json('ol-ExposedSettings', buildExposedSettings(c.env.APP_ORIGIN || 'https://localhost', '')),
          ],
      body,
    }),
    data.status
  )
}
