import { chromium } from 'playwright'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const BASE = process.env.BASE_URL || 'http://localhost:8787'
export const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..')
export const SHOTS = process.env.SHOTS_DIR || path.join(os.tmpdir(), 'cloudleaf-e2e-shots')
fs.mkdirSync(SHOTS, { recursive: true })

export async function launch() {
  return chromium.launch({ headless: process.env.HEADED ? false : true })
}

/** New context+page with console/pageerror/failed-request logging. */
export async function newPage(browser, label = 'A') {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  if (!failPage) failPage = page
  page.logs = []
  page.on('console', m => {
    if (m.type() === 'error' || m.type() === 'warning') page.logs.push(`[${label} console.${m.type()}] ${m.text()}`)
  })
  page.on('pageerror', e => page.logs.push(`[${label} pageerror] ${e.message}`))
  page.on('response', r => {
    if (r.status() >= 400) page.logs.push(`[${label} HTTP ${r.status()}] ${r.request().method()} ${r.url()}`)
  })
  return { context, page }
}

export async function shot(page, name) {
  const p = path.join(SHOTS, `${name}.png`)
  await page.screenshot({ path: p, fullPage: false })
  console.log('  screenshot', p)
  return p
}

export async function csrf(page) {
  return page.evaluate(() => document.querySelector('meta[name="ol-csrfToken"]')?.content)
}

/** fetch() inside the page (same cookies + csrf). */
export async function api(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const token = document.querySelector('meta[name="ol-csrfToken"]')?.content
    const r = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Csrf-Token': token, Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await r.text()
    let json
    try { json = JSON.parse(text) } catch { json = text }
    return { status: r.status, body: json }
  }, { method, url, body })
}

export let failPage = null
export function setFailPage(p) { failPage = p }
export const results = []
export async function step(name, fn) {
  const t = Date.now()
  try {
    await fn()
    results.push({ name, ok: true, ms: Date.now() - t })
    console.log(`PASS ${name} (${Date.now() - t} ms)`)
  } catch (e) {
    if (failPage) await shot(failPage, 'FAIL-' + name.replace(/[^a-z0-9]+/gi, '_')).catch(() => {})
    results.push({ name, ok: false, err: String(e?.message || e).split('\n')[0] })
    console.log(`FAIL ${name}: ${e?.stack || e}`)
  }
}

export function summary(pages = []) {
  console.log('\n==== SUMMARY ====')
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.err ? '  -- ' + r.err : ''}`)
  for (const p of pages) {
    const logs = [...new Set(p.logs)]
    if (logs.length) { console.log(`\n-- logs (${logs.length}) --`); for (const l of logs.slice(0, 80)) console.log(l) }
  }
  process.exitCode = results.some(r => !r.ok) ? 1 : 0
}
