#!/usr/bin/env node
// End-to-end smoke test of a running self-hosted Cloudleaf (fresh data volume, AUTH_MODE=password).
//   node selfhost/test/smoke.mjs --url http://localhost:8080 --setup-token <SETUP_TOKEN> [--migrations 13] [--compile]
// Checks: /healthz + migrations applied, /login → /setup-admin, first admin via the setup token, a project
// via the API, the editor page, a realtime (socket.io) connection that receives joinProjectResponse and,
// with --compile, a compiled PDF downloaded end to end (needs the compile container).
// Node >= 22 (global fetch + WebSocket).
import { parseArgs } from 'node:util'

const { values: a } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:8080' },
    'setup-token': { type: 'string' },
    migrations: { type: 'string' },
    compile: { type: 'boolean', default: false },
    timeout: { type: 'string', default: '120' },
  },
})
const base = a.url.replace(/\/+$/, '')
const step = (m) => console.log(`- ${m}`)
const fail = (m) => {
  console.error(`FAIL: ${m}`)
  process.exit(1)
}
const ok = (cond, m) => (cond ? undefined : fail(m))

async function waitHealthy() {
  const until = Date.now() + Number(a.timeout) * 1000
  for (;;) {
    try {
      const r = await fetch(`${base}/healthz`)
      if (r.ok) return r.json()
    } catch {}
    if (Date.now() > until) fail(`${base}/healthz not healthy after ${a.timeout}s`)
    await new Promise((r) => setTimeout(r, 1000))
  }
}

const health = await waitHealthy()
step(`healthz: ${JSON.stringify(health)}`)
if (a.migrations) ok(health.migrations === Number(a.migrations), `expected ${a.migrations} migrations, got ${health.migrations}`)

let r = await fetch(`${base}/login`, { redirect: 'manual' })
ok(r.status === 302 || r.status === 303, `/login should redirect to /setup-admin on a fresh install (got ${r.status})`)
ok((r.headers.get('location') ?? '').endsWith('/setup-admin'), `/login redirects to ${r.headers.get('location')}`)
step('/login → /setup-admin')
r = await fetch(`${base}/setup-admin`)
ok(r.status === 200 && (await r.text()).includes('setup_token'), '/setup-admin page')

if (!a['setup-token']) {
  step('no --setup-token: stopping after the anonymous checks')
  process.exit(0)
}
const email = 'admin@example.com'
const password = 'smoke-test-password-123'
r = await fetch(`${base}/setup-admin`, {
  method: 'POST',
  redirect: 'manual',
  headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ setup_token: a['setup-token'], email, first_name: 'Smoke', last_name: 'Test', password, password2: password }),
})
ok(r.status === 303, `setup-admin POST: ${r.status} ${(await r.text()).slice(0, 300)}`)
const setCookie = r.headers.getSetCookie().find((c) => c.startsWith('cloudleaf_session='))
ok(setCookie, 'no session cookie after setup-admin')
const cookie = setCookie.split(';')[0]
step(`administrator created (${email}); cookie flags: ${setCookie.split(';').slice(1).map((s) => s.trim().split('=')[0]).join(', ')}`)

r = await fetch(`${base}/project`, { headers: { cookie } })
ok(r.status === 200, `/project: ${r.status}`)
const dash = await r.text()
const csrf = dash.match(/name="ol-csrfToken" content="([^"]+)"/)?.[1]
ok(csrf, 'no csrf token on the dashboard')
step('dashboard loaded')

r = await fetch(`${base}/project/new`, {
  method: 'POST',
  headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json', origin: base },
  body: JSON.stringify({ projectName: `Smoke ${Date.now()}`, template: 'example' }),
})
ok(r.ok, `/project/new: ${r.status} ${await r.clone().text()}`)
const { project_id: projectId } = await r.json()
step(`project created: ${projectId}`)

r = await fetch(`${base}/project/${projectId}`, { headers: { cookie } })
const editor = await r.text()
ok(r.status === 200 && editor.includes('ol-project_id'), `editor page: ${r.status}`)
const scripts = [...editor.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]).filter((s) => s.startsWith('/'))
ok(scripts.length > 0, 'editor page references no scripts')
for (const s of scripts) {
  const a = await fetch(new URL(s, base), { headers: { cookie } })
  ok(a.ok, `editor asset ${s}: ${a.status}`)
  await a.arrayBuffer()
}
step(`editor page loaded (${scripts.length} script assets served)`)

// realtime: socket.io 0.9 handshake + websocket, expect joinProjectResponse
r = await fetch(`${base}/socket.io/1/?projectId=${projectId}&t=${Date.now()}`, { headers: { cookie } })
const hs = await r.text()
ok(r.ok, `socket.io handshake: ${r.status} ${hs}`)
const sid = hs.split(':')[0]
const wsUrl = `${base.replace(/^http/, 'ws')}/socket.io/1/websocket/${sid}?projectId=${projectId}`
const join = await new Promise((resolve) => {
  const ws = new WebSocket(wsUrl, { headers: { cookie, origin: base } })
  const t = setTimeout(() => (ws.close(), resolve(null)), 15000)
  ws.onmessage = (ev) => {
    const msg = String(ev.data)
    if (msg.includes('joinProjectResponse')) {
      clearTimeout(t)
      ws.close()
      resolve(msg)
    }
  }
  ws.onerror = () => (clearTimeout(t), resolve(null))
})
ok(join, 'no joinProjectResponse over the websocket')
const rootDocId = join.match(/"rootDoc_id":"([0-9a-f]{24})"/)?.[1]
step(`websocket connected, joinProjectResponse received (rootDoc ${rootDocId})`)

if (a.compile) {
  const started = Date.now()
  r = await fetch(`${base}/project/${projectId}/compile?auto_compile=false`, {
    method: 'POST',
    headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ rootDoc_id: rootDocId, draft: false, check: 'silent', incrementalCompilesEnabled: true }),
  })
  const res = await r.json()
  ok(res.status === 'success', `compile: ${JSON.stringify(res).slice(0, 500)}`)
  const pdf = res.outputFiles.find((f) => f.path === 'output.pdf')
  ok(pdf, 'no output.pdf')
  r = await fetch(new URL(pdf.url, base), { headers: { cookie } })
  const bytes = new Uint8Array(await r.arrayBuffer())
  ok(r.ok && new TextDecoder().decode(bytes.slice(0, 5)) === '%PDF-', `PDF download: ${r.status}`)
  step(`compiled in ${Date.now() - started} ms: output.pdf ${bytes.length} bytes`)
}
console.log('smoke test passed')
