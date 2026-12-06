/**
 * Minimal re-implementation of Overleaf's layout-base.pug / layout-react.pug /
 * _metadata.pug for the Worker (no pug at runtime).
 */
import type { WebpackManifest } from './manifest'
import { assetPath, entrypointAssets } from './manifest'
import { APP_NAME } from './defaults'

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export type MetaType = 'string' | 'json' | 'boolean' | 'number'

export interface Meta {
  name: string
  type: MetaType
  value: unknown
}

export const meta = {
  str: (name: string, value: string | undefined | null): Meta => ({ name, type: 'string', value }),
  json: (name: string, value: unknown): Meta => ({ name, type: 'json', value }),
  bool: (name: string, value: boolean | undefined): Meta => ({ name, type: 'boolean', value }),
  num: (name: string, value: number | undefined): Meta => ({ name, type: 'number', value }),
}

/**
 * Render one meta tag with pug semantics (FE reader: frontend/js/utils/meta.ts):
 *  - boolean: `content` attribute present iff true
 *  - null/undefined: no `content` attribute
 *  - json/number: JSON.stringify
 *  - string: as is (untyped tags have no data-type, like pug's default)
 */
export function renderMeta(m: Meta): string {
  const dataType = m.type === 'string' ? '' : ` data-type="${m.type}"`
  let content = ''
  if (m.type === 'boolean') {
    content = m.value ? ' content' : ''
  } else if (m.value !== undefined && m.value !== null) {
    const raw = m.type === 'string' ? String(m.value) : JSON.stringify(m.value)
    content = ` content="${escapeHtml(raw)}"`
  }
  return `<meta name="${escapeHtml(m.name)}"${dataType}${content}>`
}

export interface ShellOptions {
  manifest: WebpackManifest
  entrypoint: string
  /** Already translated page title (without the " - Cloudleaf, Online LaTeX Editor" suffix). */
  title?: string
  lang?: string
  htmlClass?: string
  bodyClasses?: string[]
  initialTheme?: string
  metas: Meta[]
  /** Raw HTML of the body content. */
  body: string
  /** Show "Skip to content" link (layout-base.pug). */
  skipToContent?: boolean
  /** Scripts emitted before the entrypoint scripts (e.g. /socket.io/socket.io.js). */
  preScripts?: string[]
  /** `defer` on script tags (ide-react.pug sets deferScripts=true). */
  deferScripts?: boolean
  noindex?: boolean
  viewport?: boolean
}

export function renderShell(o: ShellOptions): string {
  const lang = o.lang ?? 'en'
  const { js, css } = entrypointAssets(o.manifest, o.entrypoint)
  const mainCss = assetPath(o.manifest, 'main-style.css')
  const langJson = assetPath(o.manifest, `${lang}-json.js`)
  const fullTitle = o.title ? `${o.title} - ${APP_NAME}, Online LaTeX Editor` : `${APP_NAME}, Online LaTeX Editor`
  const description =
    'An online LaTeX editor that’s easy to use. No installation, real-time collaboration, version control, hundreds of LaTeX templates, and more.'
  const defer = o.deferScripts ? ' defer' : ''

  const head: string[] = [
    '<meta charset="utf-8">',
    `<title translate="no">${escapeHtml(fullTitle)}</title>`,
    `<meta name="twitter:title" content="${escapeHtml(o.title ?? fullTitle)}">`,
    `<meta name="og:title" content="${escapeHtml(o.title ?? fullTitle)}">`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    `<meta itemprop="image" content="/apple-touch-icon.png">`,
    `<meta name="image" content="/apple-touch-icon.png">`,
    `<meta itemprop="name" content="${APP_NAME}, the Online LaTeX Editor">`,
    o.noindex !== false ? '<meta name="robots" content="noindex, nofollow">' : '',
    o.viewport !== false
      ? '<meta name="viewport" content="width=device-width, initial-scale=1.0, user-scalable=yes">'
      : '',
    '<link rel="icon" sizes="32x32" href="/favicon-32x32.png">',
    '<link rel="icon" sizes="16x16" href="/favicon-16x16.png">',
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml">',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
    '<link rel="mask-icon" href="/mask-favicon.svg" color="#F38020">',
    '<meta name="theme-color" content="#F38020">',
    '<link rel="manifest" href="/web.sitemanifest.json">',
    mainCss ? `<link rel="stylesheet" href="${escapeHtml(mainCss)}" id="main-stylesheet">` : '',
    ...css.map(f => `<link rel="stylesheet" href="${escapeHtml(f)}">`),
    o.entrypoint !== 'marketing' && langJson ? `<link rel="preload" href="${escapeHtml(langJson)}" as="script">` : '',
    ...o.metas.map(renderMeta),
  ].filter(Boolean)

  const bodyAttrs = [
    o.bodyClasses?.length ? ` class="${escapeHtml(o.bodyClasses.join(' '))}"` : '',
    ' data-theme="light"',
    o.initialTheme ? ` data-initial-theme="${escapeHtml(o.initialTheme)}"` : '',
  ].join('')

  const scripts = [
    ...(o.preScripts ?? []).map(src => `<script type="text/javascript" src="${escapeHtml(src)}"${defer}></script>`),
    ...js.map(src => `<script type="text/javascript" src="${escapeHtml(src)}"${defer}></script>`),
  ]

  return [
    '<!DOCTYPE html>',
    `<html lang="${escapeHtml(lang)}"${o.htmlClass ? ` class="${escapeHtml(o.htmlClass)}"` : ''}>`,
    '<head>',
    ...head,
    '</head>',
    `<body${bodyAttrs}>`,
    o.skipToContent ? '<a class="skip-to-content" href="#main-content">Skip to content</a>' : '',
    o.body,
    ...scripts,
    '</body>',
    '</html>',
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * License attribution link (Cloudleaf is a port of Overleaf, AGPL-3.0). Cloudleaf branding: no
 * longer rendered in the UI; the license stays in the repository. Kept exported for reuse.
 */
export const FOOTER_ATTRIBUTION =
  '<a href="https://github.com/overleaf/overleaf" class="small" target="_blank" rel="noopener">Based on Overleaf (AGPL)</a>'

/** layout/thin-footer.pug (server-ce variant), empty: no "Powered by Overleaf" / attribution text. */
export function thinFooter(): string {
  return `<footer class="site-footer"><div class="site-footer-content hidden-print"><div class="row">
<ul class="site-footer-items col-lg-9"></ul>
<ul class="site-footer-items col-lg-3 text-end"></ul>
</div></div></footer>`
}

export function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    },
  })
}
