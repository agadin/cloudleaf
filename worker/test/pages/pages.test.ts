import { describe, it, expect, beforeAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  renderEditorPage,
  renderErrorPage,
  renderProjectListPage,
  renderSettingsPage,
  renderTemplateGalleryPage,
  renderTemplatePage,
  renderTokenAccessPage,
  setManifestForTesting,
} from '../../src/pages'
import type { SessionUser } from '../../src/contracts'

const DIST = path.resolve(__dirname, '../../../frontend/dist')
const hasDist = fs.existsSync(path.join(DIST, 'manifest.json'))

/** ASSETS binding backed by frontend/dist on disk. */
const ASSETS = {
  async fetch(input: Request | string) {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const file = path.join(DIST, decodeURIComponent(url.pathname))
    if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      return new Response('not found', { status: 404 })
    }
    return new Response(fs.readFileSync(file))
  },
} as unknown as Fetcher

const user: SessionUser = { id: '5f1e7c3a9b8d4e0012345678', email: 'me@example.com', firstName: 'Ada', lastName: 'Lovelace' }
const c = { env: { ASSETS, APP_ORIGIN: 'https://cloudleaf.example.com' }, req: { path: '/x' } } as any
const base = { user, csrfToken: 'csrf-abc' }
const projectId = '6a0f00000000000000000001'

function metas(html: string): Map<string, { type?: string; content?: string; hasContent: boolean }> {
  const out = new Map()
  for (const m of html.matchAll(/<meta name="(ol-[^"]+)"([^>]*)>/g)) {
    const attrs = m[2]
    const type = /data-type="([^"]+)"/.exec(attrs)?.[1]
    const contentMatch = /\scontent(?:="([^"]*)")?/.exec(attrs)
    const decode = (s: string) =>
      s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    out.set(m[1], { type, content: contentMatch?.[1] !== undefined ? decode(contentMatch[1]) : undefined, hasContent: !!contentMatch })
  }
  return out
}

/** getMeta() semantics from frontend/js/utils/meta.ts */
function getMeta(html: string, name: string): unknown {
  const m = metas(html).get(name)
  if (!m) return undefined
  if (m.type === 'boolean') return m.hasContent
  if (m.type === 'json' || m.type === 'number') return m.content ? JSON.parse(m.content) : undefined
  return m.content ?? ''
}

function assetRefs(html: string): string[] {
  return [...html.matchAll(/<(?:script[^>]*\ssrc|link[^>]*\shref)="(\/[^"]*)"/g)].map(m => m[1])
}

async function check(res: Response) {
  expect(res.status).toBeLessThan(600)
  expect(res.headers.get('content-type')).toMatch(/text\/html/)
  const html = await res.text()
  const refs = assetRefs(html)
  expect(refs.length).toBeGreaterThan(3)
  for (const ref of refs) {
    expect(fs.existsSync(path.join(DIST, ref.split('?')[0])), `missing asset ${ref}`).toBe(true)
  }
  // every json/number meta must be parseable
  for (const [name, m] of metas(html)) {
    if ((m.type === 'json' || m.type === 'number') && m.content) {
      expect(() => JSON.parse(m.content!), name).not.toThrow()
    }
  }
  return html
}

describe.skipIf(!hasDist)('page shells against frontend/dist', () => {
  beforeAll(() => setManifestForTesting(null))

  it('project list', async () => {
    const html = await check(
      await renderProjectListPage(c, {
        ...base,
        projects: [{ id: projectId, name: 'Thesis', lastUpdated: new Date().toISOString(), lastUpdatedBy: null, archived: false, trashed: false, accessLevel: 'owner', source: 'owner' }],
        tags: [],
      })
    )
    expect(html).toContain('<div id="project-list-root"></div>')
    expect(getMeta(html, 'ol-prefetchedProjectsBlob')).toMatchObject({ totalSize: 1 })
    expect(getMeta(html, 'ol-csrfToken')).toBe('csrf-abc')
    expect(getMeta(html, 'ol-user_id')).toBe(user.id)
    expect((getMeta(html, 'ol-ExposedSettings') as any).appName).toBe('Cloudleaf')
    expect((getMeta(html, 'ol-ExposedSettings') as any).enableSubscriptions).toBe(false)
    expect((getMeta(html, 'ol-navbar') as any).enableUpgradeButton).toBe(false)
    expect((getMeta(html, 'ol-navbar') as any).showSignUpLink).toBe(false)
    // branding: no "Powered by Overleaf" and no attribution text
    const footer = getMeta(html, 'ol-footer') as any
    expect(footer.showPoweredBy).toBe(false)
    expect(JSON.stringify(footer.rightItems)).not.toContain('Overleaf')
    expect(html).toContain('<link rel="mask-icon" href="/mask-favicon.svg" color="#F38020">')
    expect(getMeta(html, 'ol-isManagedAccount')).toBe(false)
    expect(getMeta(html, 'ol-cannot-change-password')).toBe(true)
    expect(html).toMatch(/<meta name="ol-isManagedAccount" data-type="boolean">/)
    expect(html).toContain('id="main-stylesheet"')
    expect(html).toMatch(/rel="preload" href="\/js\/en-json-[0-9a-f]+\.js" as="script"/)
  })

  it('editor', async () => {
    const html = await check(await renderEditorPage(c, { ...base, projectId, projectName: 'Thesis <draft>' }))
    expect(html).toContain('<main id="ide-root">')
    expect(html).toContain('class="fixed-size-document"')
    expect(getMeta(html, 'ol-project_id')).toBe(projectId)
    expect(getMeta(html, 'ol-projectName')).toBe('Thesis <draft>')
    expect(html).not.toContain('Thesis <draft>')
    expect(getMeta(html, 'ol-splitTestVariants')).toMatchObject({ 'command-palette': 'enabled', 'word-count-client': 'enabled', 'revert-file': 'enabled', 'revert-project': 'enabled' })
    expect(getMeta(html, 'ol-otMigrationStage')).toBeUndefined()
    expect(getMeta(html, 'ol-useShareJsHash')).toBe(true)
    expect(getMeta(html, 'ol-showUpgradePrompt')).toBe(false)
    expect(getMeta(html, 'ol-capabilities')).toEqual(['chat']) // link sharing is not offered
    expect((getMeta(html, 'ol-user') as any).features.trackChanges).toBe(true)
    expect(getMeta(html, 'ol-maxDocLength')).toBe(2097152)
    expect((getMeta(html, 'ol-languages') as any[]).some(l => l.dic === 'en_GB')).toBe(true)
    // socket.io client must load before the bundle
    const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map(m => m[1])
    expect(scripts[0]).toBe('/socket.io/socket.io.js')
    expect(scripts.some(s => /\/js\/pages\/ide-[0-9a-f]+\.js$/.test(s))).toBe(true)
    expect(fs.readFileSync(path.join(DIST, 'socket.io/socket.io.js'), 'utf8')).toContain('0.9.17-overleaf-6')
  })

  it('detached pdf window', async () => {
    const html = await check(await renderEditorPage(c, { ...base, projectId, projectName: 'T', detachRole: 'detached' }))
    expect(html).toContain('id="pdf-preview-detached-root"')
    expect(getMeta(html, 'ol-detachRole')).toBe('detached')
  })

  it('settings', async () => {
    const html = await check(await renderSettingsPage(c, { ...base }))
    expect(html).toContain('<div id="settings-page-root"></div>')
    expect(getMeta(html, 'ol-hasPassword')).toBe(false)
    expect(getMeta(html, 'ol-isExternalAuthenticationSystemUsed')).toBe(true)
    expect(getMeta(html, 'ol-emailAddressLimit')).toBe(1)
    expect(html).not.toContain('Based on Overleaf (AGPL)')
    expect(html).not.toContain('Powered by Overleaf')
  })

  it('token access, templates, errors', async () => {
    const t = await check(await renderTokenAccessPage(c, { ...base, postUrl: '/read/abcdefghijkl/grant' }))
    expect(getMeta(t, 'ol-postUrl')).toBe('/read/abcdefghijkl/grant')
    await check(await renderTemplateGalleryPage(c, { ...base, category: 'all' }))
    await check(await renderTemplatePage(c, { ...base, template: { id: 'x' } }))
    const e = await renderErrorPage(c, { status: 404 })
    expect(e.status).toBe(404)
    await check(e)
  })

  it('cloudleaf module wiring (placeholder) is in the bundle', () => {
    const js = fs.readdirSync(path.join(DIST, 'js')).filter(f => f.endsWith('.js'))
    expect(js.some(f => fs.readFileSync(path.join(DIST, 'js', f), 'utf8').includes('data-cloudleaf-modules'))).toBe(true)
  })

  it('xhr-polling fallback is patched out of the bundle', () => {
    const js = fs.readdirSync(path.join(DIST, 'js')).filter(f => f.endsWith('.js'))
    const all = js.map(f => fs.readFileSync(path.join(DIST, 'js', f), 'utf8')).join('\n')
    // connection-manager.ts (patched): connect option + reconnect both pin websocket
    expect(all).toContain('transports:["websocket"]')
    expect(all).toContain('transports=["websocket"]')
    expect(all).not.toContain('transports=["xhr-polling"]')
  })
})
