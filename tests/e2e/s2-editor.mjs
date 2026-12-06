// Scenario 2: editor features on a fresh example project.
import { launch, newPage, shot, step, summary, api, BASE, REPO } from './lib.mjs'
const IMAGE = process.env.IMAGE || `${REPO}/samples/sample-large/figures/figure.jpg`
const stamp = Date.now().toString(36)
const b = await launch(); const { page } = await newPage(b)
await page.goto(BASE + '/project')
const created = await api(page, 'POST', '/project/new', { projectName: `Editor ${stamp}`, template: 'example' })
const pid = created.body.project_id
console.log('project', pid)
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
const tree = () => page.locator('.file-tree')
const treeItem = name => page.locator('.file-tree [role=treeitem]', { hasText: name }).first()
const editor = () => page.locator('.cm-content').first()

async function openFileMenu(name) {
  await treeItem(name).click()
  await treeItem(name).locator('button[aria-label*="enu"], .entity-menu-toggle').first().click()
}

await step('editor loads (no Loading hang)', async () => {
  const t = Date.now()
  await page.goto(`${BASE}/project/${pid}`)
  await editor().waitFor({ timeout: 30000 })
  await page.getByText('\\documentclass').first().waitFor()
  console.log('  editor ready in', Date.now() - t, 'ms')
  if (await page.getByText(/^Loading…?$/).isVisible().catch(() => false)) throw new Error('Loading still visible')
  await shot(page, 's2-01-editor-loaded')
})
await step('outline shows sections', async () => {
  await page.locator('.outline-container, .outline-pane').getByText('Introduction').first().waitFor({ timeout: 10000 })
  await shot(page, 's2-02-outline')
})
await step('file tree: new file', async () => {
  await page.getByRole('button', { name: /^new file$/i }).first().click()
  const input = page.locator('.modal input[type=text]').first()
  await input.fill(`chap-${stamp}.tex`)
  await page.locator('.modal').getByRole('button', { name: /^create$/i }).click()
  await treeItem(`chap-${stamp}.tex`).waitFor()
})
await step('file tree: new folder', async () => {
  await page.getByRole('button', { name: /^new folder$/i }).first().click()
  await page.locator('.modal input[type=text]').first().fill(`dir-${stamp}`)
  await page.locator('.modal').getByRole('button', { name: /^create$/i }).click()
  await treeItem(`dir-${stamp}`).waitFor()
})
await step('file tree: rename file', async () => {
  await openFileMenu(`chap-${stamp}.tex`)
  await page.getByRole('menuitem', { name: /^rename$/i }).click()
  const input = page.locator('.file-tree input[type=text]').first()
  await input.fill(`renamed-${stamp}.tex`)
  await input.press('Enter')
  await treeItem(`renamed-${stamp}.tex`).waitFor()
  await shot(page, 's2-03-tree-crud')
})
await step('file tree: delete file', async () => {
  await openFileMenu(`renamed-${stamp}.tex`)
  await page.getByRole('menuitem', { name: /^delete$/i }).click()
  await page.locator('.modal').getByRole('button', { name: /^delete$/i }).click()
  await treeItem(`renamed-${stamp}.tex`).waitFor({ state: 'detached' })
})
await step('file tree: upload image', async () => {
  await page.getByRole('button', { name: /^upload$/i }).first().click()
  const fileInput = page.locator('.modal input[type=file]').first()
  await fileInput.setInputFiles(IMAGE)
  await treeItem('fold.jpg').waitFor({ timeout: 30000 })
  await treeItem('fold.jpg').click()
  await page.locator('img[alt="fold.jpg"], .file-view img').first().waitFor({ timeout: 15000 })
  await shot(page, 's2-04-image-uploaded')
  await treeItem('main.tex').click()
  await editor().waitFor()
})
await step('visual editor toggle', async () => {
  await page.locator('label', { hasText: /^Visual$/ }).first().click()
  await page.locator('.ol-cm-heading, .ol-cm-title, .ol-cm-maketitle, .ol-cm-environment-abstract').first().waitFor({ timeout: 15000 })
  await shot(page, 's2-05-visual')
  await page.locator('label', { hasText: /^Code$/ }).first().click()
  await page.getByText('\\documentclass').first().waitFor()
})
await step('symbol palette', async () => {
  await page.getByRole('button', { name: /symbol/i }).first().click()
  await page.getByRole('tab', { name: 'Greek' }).waitFor({ timeout: 10000 })
  await page.locator('.symbol-palette-item[aria-label*=alpha]').first().click()
  await page.locator('.cm-content').getByText('\\alpha').first().waitFor()
  await shot(page, 's2-06-symbol-palette')
  await page.locator('.symbol-palette-close-button').click()
  await page.getByRole('tab', { name: 'Greek' }).waitFor({ state: 'detached' })
})
await step('spell check underline', async () => {
  await editor().click()
  await page.keyboard.press(`${mod}+End`)
  await page.locator('.cm-line', { hasText: 'We hope you find Overleaf useful!' }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' This sentance has a mispeled wordd.')
  await page.locator('.ol-cm-spelling-error', { hasText: /mispeled|wordd|sentance/ }).first().waitFor({ timeout: 30000 })
  await shot(page, 's2-07-spellcheck')
})
await step('word count', async () => {
  // new editor: File/Tools menu → Word count
  let opened = false
  for (const menu of ['File', 'Tools', 'Edit', 'View']) {
    const m = page.getByRole('button', { name: menu, exact: true }).or(page.getByRole('menuitem', { name: menu, exact: true })).first()
    if (!(await m.count())) continue
    await m.click()
    const wc = page.getByRole('menuitem', { name: /word count/i }).or(page.getByText(/^word count$/i)).first()
    if (await wc.isVisible().catch(() => false)) { await wc.click(); opened = true; break }
    await page.keyboard.press('Escape')
  }
  if (!opened) throw new Error('no Word count menu item found')
  const modal = page.locator('.modal')
  await modal.waitFor()
  await page.waitForTimeout(3000)
  await shot(page, 's2-08-word-count')
  console.log('  word count modal:', (await modal.innerText()).replace(/\s+/g, ' ').slice(0, 300))
  await page.keyboard.press('Escape')
})
await step('full project search', async () => {
  await page.getByRole('tab', { name: /search/i }).or(page.getByRole('button', { name: /^search$/i })).first().click()
  const input = page.getByPlaceholder(/search all project/i).first()
  await input.fill('Introduction')
  await input.press('Enter')
  await page.getByText(/\d+ results? in \d+ files?/).first().waitFor({ timeout: 15000 })
  await shot(page, 's2-09-project-search')
})
await step('command palette lists AI commands', async () => {
  await editor().click()
  await page.keyboard.press(`${mod}+p`)
  const pal = page.locator('[class*=command-palette]').first()
  await pal.waitFor({ timeout: 10000 })
  await page.keyboard.type('AI')
  await pal.getByText(/AI:/).first().waitFor({ timeout: 5000 })
  await shot(page, 's2-10-command-palette')
  console.log('  palette:', (await pal.innerText()).replace(/\s+/g, ' ').slice(0, 300))
})
await step('AI command graceful result', async () => {
  const pal = page.locator('[class*=command-palette]').first()
  await pal.getByText(/AI:/).first().click()
  await page.waitForTimeout(8000)
  await shot(page, 's2-11-ai-command')
})
summary([page])
await b.close()
