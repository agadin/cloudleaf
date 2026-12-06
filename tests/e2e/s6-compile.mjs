// Scenario 6: compile with containers disabled → clean error state (no crash, editor stays usable).
// With a working compiler container (EXPECT_PDF=1) it instead expects a rendered PDF.
import { launch, newPage, shot, step, summary, api, BASE } from './lib.mjs'
const stamp = Date.now().toString(36)
const b = await launch(); const { page } = await newPage(b)
await page.goto(BASE + '/project')
const pid = (await api(page, 'POST', '/project/new', { projectName: `Compile ${stamp}`, template: 'example' })).body.project_id
await step('auto-compile on open settles (no spinner hang)', async () => {
  await page.goto(`${BASE}/project/${pid}`); await page.locator('.cm-content').waitFor()
  await page.getByRole('button', { name: /^recompile$/i }).first().waitFor({ timeout: 60000 })
  await shot(page, 's6-01-initial-compile')
})
await step('Recompile → error state or PDF', async () => {
  const resp = page.waitForResponse(r => r.url().includes(`/project/${pid}/compile`) && r.request().method() === 'POST', { timeout: 120000 })
  await page.getByRole('button', { name: /^recompile$/i }).first().click()
  const r = await resp
  const body = await r.json().catch(() => ({}))
  console.log('  compile HTTP', r.status(), 'status:', body.status)
  await page.getByRole('button', { name: /^recompile$/i }).first().waitFor({ timeout: 120000 })
  if (process.env.EXPECT_PDF) {
    await page.locator('.pdf-viewer canvas, .pdfjs-viewer canvas, .pdf-page canvas').first().waitFor({ timeout: 60000 })
  } else {
    await page.getByText(/server error|temporarily unavailable|compile.*(failed|error)/i).first().waitFor({ timeout: 30000 })
  }
  await shot(page, 's6-02-after-recompile')
})
await step('logs/other-files menu opens without crashing', async () => {
  await page.getByRole('button', { name: /other logs and files/i }).first().click()
  await page.waitForTimeout(500)
  await shot(page, 's6-03-other-logs')
  await page.keyboard.press('Escape')
})
await step('editor still usable after failed compile', async () => {
  await page.locator('.cm-content').click()
  await page.keyboard.type('% still editable')
  await page.locator('.cm-content').getByText('% still editable').waitFor()
  if (page.logs.some(l => l.includes('pageerror'))) throw new Error('page errors: ' + page.logs.filter(l => l.includes('pageerror')).join(' | '))
})
summary([page])
await b.close()
