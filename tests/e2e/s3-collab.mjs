// Scenario 3: two browser contexts on one project — convergence, emoji, 50 KB paste, presence, offline→online.
import { launch, newPage, shot, step, summary, api, BASE } from './lib.mjs'
const stamp = Date.now().toString(36)
const b = await launch()
const A = await newPage(b, 'A'), B = await newPage(b, 'B')
const pa = A.page, pb = B.page
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
// Proxy A's websockets so the test can really drop them (context.setOffline does not close open sockets).
let aOffline = false
const aSockets = []
await A.context.routeWebSocket(/\/socket\.io\//, ws => {
  if (aOffline) { ws.close({ code: 1006, reason: 'offline' }); return }
  ws.connectToServer()
  aSockets.push(ws)
})
await pa.goto(BASE + '/project')
const pid = (await api(pa, 'POST', '/project/new', { projectName: `Collab ${stamp}`, template: 'none' })).body.project_id
console.log('project', pid)

const docText = p => p.evaluate(() => document.querySelector('.cm-content').cmView.view.state.doc.toString())
const connected = p => p.evaluate(() => !document.querySelector('.alert, [class*=connection]')?.innerText?.match(/reconnect|lost|offline/i))
async function waitConverged(timeout = 20000) {
  const t = Date.now(); let ta, tb
  while (Date.now() - t < timeout) {
    ta = await docText(pa); tb = await docText(pb)
    if (ta === tb) return ta
    await pa.waitForTimeout(250)
  }
  throw new Error(`not converged: A=${ta.length} chars, B=${tb.length} chars`)
}
async function gotoLine(p, n) {
  await p.evaluate(n => {
    const v = document.querySelector('.cm-content').cmView.view
    const line = v.state.doc.line(Math.min(n, v.state.doc.lines))
    v.dispatch({ selection: { anchor: line.to } }); v.focus()
  }, n)
}

await step('both contexts open editor', async () => {
  await Promise.all([pa.goto(`${BASE}/project/${pid}`), pb.goto(`${BASE}/project/${pid}`)])
  await Promise.all([pa.locator('.cm-content').waitFor(), pb.locator('.cm-content').waitFor()])
  await pa.waitForTimeout(1500)
  if ((await docText(pa)) !== (await docText(pb))) throw new Error('initial docs differ')
})
await step('presence: online user + remote cursor visible', async () => {
  await gotoLine(pa, 3)
  await pa.keyboard.type('x')
  await pb.locator('.ol-cm-cursorHighlight').first().waitFor({ timeout: 15000 })
  await pb.locator('.online-users .online-user, .online-user-circle, [class*=online-user]').first().waitFor({ timeout: 15000 })
  console.log('  B sees', await pb.locator('.ol-cm-cursorHighlight').count(), 'remote cursor(s)')
  await shot(pb, 's3-01-presence-B-sees-A')
})
await step('concurrent typing incl. emoji converges', async () => {
  await gotoLine(pa, 4); await gotoLine(pb, 8)
  // keyboard.type() sends emoji as separate UTF-16 halves; real input (IME/emoji picker) arrives as one
  // insertText, so emoji go through insertText while plain text is typed key by key.
  const typeMixed = async (p, parts) => { for (const x of parts) x.emoji ? await p.keyboard.insertText(x.emoji) : await p.keyboard.type(x, { delay: 15 }) }
  await Promise.all([
    typeMixed(pa, [' A-typing ', { emoji: '😀' }, { emoji: '🎉' }, ' naïve ']),
    typeMixed(pb, [' B-typing ', { emoji: '👩‍💻' }, ' Ωμέγα ']),
  ])
  // same-line race too
  await gotoLine(pa, 10); await gotoLine(pb, 10)
  await Promise.all([pa.keyboard.type('[A1][A2][A3]', { delay: 10 }), pb.keyboard.type('[B1][B2][B3]', { delay: 10 })])
  const text = await waitConverged()
  console.log('  doc now:', JSON.stringify(text.split('\n').slice(0, 12)))
  // Upstream parity: Overleaf's sharejs-text-ot editor (filter-characters.ts) and document-updater
  // (_sanitizeUpdate) replace every UTF-16 surrogate with U+FFFD, so astral emoji become '\uFFFD\uFFFD'.
  // BMP text (accents, Greek, ZWJ) must survive; both sides must hold the identical string.
  for (const s of ['A-typing \uFFFD\uFFFD\uFFFD\uFFFD naïve', 'B-typing \uFFFD\uFFFD\u200D\uFFFD\uFFFD Ωμέγα', '[A3]', '[B3]']) if (!text.includes(s)) throw new Error('missing ' + JSON.stringify(s))
  await shot(pa, 's3-02-converged-A'); await shot(pb, 's3-02-converged-B')
})
await step('50 KB paste propagates', async () => {
  const big = Array.from({ length: 1000 }, (_, i) => `Line ${i} lorem ipsum dolor sit amet ✓ ${'x'.repeat(20)}`).join('\n')
  console.log('  paste size', new TextEncoder().encode(big).length, 'bytes')
  await A.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE })
  await gotoLine(pa, 2)
  await pa.evaluate(t => navigator.clipboard.writeText(t), big)
  await pa.keyboard.press(`${mod}+v`)
  await pb.waitForFunction(() => document.querySelector('.cm-content').cmView.view.state.doc.toString().includes('Line 999 lorem'), null, { timeout: 30000 })
  const text = await waitConverged()
  if (!text.includes(big)) throw new Error('paste not intact')
  await shot(pb, 's3-03-paste-B')
})
await step('offline edits catch up after reconnect', async () => {
  aOffline = true
  await A.context.setOffline(true)
  for (const ws of aSockets.splice(0)) await ws.close({ code: 1006, reason: 'offline' }).catch(() => {})
  await pa.getByText(/lost connection|reconnecting|offline|not connected/i).first().waitFor({ timeout: 20000 })
  await gotoLine(pa, 1); await pa.keyboard.type('% offline edit from A\n')
  await gotoLine(pb, 1); await pb.keyboard.type('% online edit from B while A offline\n')
  await shot(pa, 's3-04-A-offline')
  aOffline = false
  await A.context.setOffline(false)
  // the client backs off before retrying; nudge it like a user would
  await pa.getByRole('button', { name: /try now|reconnect/i }).first().click({ timeout: 5000 }).catch(() => {})
  const text = await waitConverged(60000)
  if (!text.includes('% offline edit from A') || !text.includes('% online edit from B')) throw new Error('lost an edit')
  await shot(pa, 's3-05-A-reconnected')
})
await step('reload B shows persisted converged doc', async () => {
  const before = await docText(pa)
  await pb.reload(); await pb.locator('.cm-content').waitFor(); await pb.waitForTimeout(1000)
  if ((await docText(pb)) !== before) throw new Error('reload differs')
})
summary([pa, pb])
await b.close()
