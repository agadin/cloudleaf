// Scenario 1: dashboard — create blank + example, rename, tag, trash/restore, clone, upload zip.
import { launch, newPage, shot, step, summary, api, BASE, REPO } from './lib.mjs'
import path from 'node:path'
import fs from 'node:fs'
// Largest project zip the upload modal accepts (MAX_PROJECT_ZIP_SIZE in
// frontend/web/frontend/js/features/project-list/cloudleaf/zip-import.ts). Zips > 20 MB are
// unpacked in the browser and imported file by file; each file must be <= 50 MB.
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD_MB || 2048) * 1024 * 1024
const SAMPLES = process.env.SAMPLES_DIR || path.join(REPO, 'samples')

/** Number of importable files in a zip (central directory; skips folders and ignored paths). */
function zipFileCount(file) {
  const buf = fs.readFileSync(file)
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocd < 0) return null
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  let n = 0
  for (let i = 0; i < count; i++) {
    const nameLen = buf.readUInt16LE(p + 28), extra = buf.readUInt16LE(p + 30), comment = buf.readUInt16LE(p + 32)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    const base = name.split('/').pop().toLowerCase()
    const ignored = name.endsWith('/') || name.split('/').some(x => ['__MACOSX', '.git', '.texpadtmp', '.R', '.venv', 'venv'].includes(x)) ||
      (base.startsWith('.') && base !== '.latexmkrc') ||
      /\.(dvi|aux|log|toc|out|pdfsync|synctex|fdb_latexmk|fls|nlo|ind|glo|gls|glg|bbl|blg|doc|docx|gz|swp)$/.test(base)
    if (!ignored) n++
    p += 46 + nameLen + extra + comment
  }
  return n
}
const stamp = Date.now().toString(36)
const b = await launch(); const { page } = await newPage(b)

async function createFromMenu(item, name) {
  await page.goto(BASE + '/project')
  await page.getByText(/^(Create a new project|New project)$/).first().click()
  await page.getByText(item, { exact: true }).click()
  const input = page.locator('.modal input').first()
  await input.fill(name)
  await page.getByRole('button', { name: /^create$/i }).click()
  await page.waitForURL(/\/project\/[0-9a-f]{24}/, { timeout: 20000 })
  return page.url().match(/[0-9a-f]{24}/)[0]
}
async function row(name) { return page.locator('tr', { hasText: name }).first() }
async function selectRow(name) {
  const r = await row(name)
  await r.locator('input[type=checkbox]').check()
}

let blankId, exampleId
await step('create blank project', async () => {
  blankId = await createFromMenu('Blank project', `Blank ${stamp}`)
  await page.locator('.cm-content').first().waitFor({ timeout: 30000 })
  await shot(page, 's1-01-blank-editor')
})
await step('create example project', async () => {
  exampleId = await createFromMenu('Example project', `Example ${stamp}`)
  await page.locator('.cm-content').first().waitFor({ timeout: 30000 })
  await shot(page, 's1-02-example-editor')
})
await step('dashboard lists both', async () => {
  await page.goto(BASE + '/project')
  await page.getByText(`Blank ${stamp}`).waitFor()
  await page.getByText(`Example ${stamp}`).waitFor()
  await shot(page, 's1-03-list')
})
await step('rename blank project', async () => {
  await selectRow(`Blank ${stamp}`)
  await page.getByRole('button', { name: /^more$/i }).click()
  await page.getByRole('menuitem', { name: /rename/i }).click()
  const input = page.locator('.modal input[type=text]')
  await input.fill(`Renamed ${stamp}`)
  await page.locator('.modal').getByRole('button', { name: /^rename$/i }).click()
  await page.getByText(`Renamed ${stamp}`).waitFor()
  await shot(page, 's1-04-renamed')
})
await step('tag project (create new tag)', async () => {
  await page.goto(BASE + '/project')
  await selectRow(`Renamed ${stamp}`)
  await page.getByRole('button', { name: /^tags$/i }).click()
  await page.getByText(/create new tag/i).click()
  await page.locator('.modal input').fill(`tag-${stamp}`)
  await page.locator('.modal').getByRole('button', { name: /^create$/i }).click()
  await page.locator('.modal').waitFor({ state: 'detached' })
  await page.locator('.sidebar, nav').getByText(`tag-${stamp}`).first().waitFor()
  await page.getByText(`tag-${stamp}`).first().click() // filter by tag
  await page.getByText(`Renamed ${stamp}`).waitFor()
  await shot(page, 's1-05-tagged')
  const tags = await api(page, 'GET', '/tag')
  if (!JSON.stringify(tags.body).includes(blankId)) throw new Error('tag not persisted: ' + JSON.stringify(tags.body))
})
await step('clone (make a copy)', async () => {
  await page.goto(BASE + '/project')
  const r = await row(`Example ${stamp}`)
  await r.getByRole('button', { name: /copy/i }).click()
  await page.locator('.modal input[type=text]').fill(`Clone ${stamp}`)
  await page.locator('.modal').getByRole('button', { name: /^copy$/i }).click()
  // upstream behaviour: the copy is added to the list (no navigation)
  await page.getByRole("link", { name: `Clone ${stamp}` }).waitFor()
  await page.reload()
  await page.getByRole("link", { name: `Clone ${stamp}` }).waitFor()
  await shot(page, 's1-06-cloned')
})
await step('trash and restore', async () => {
  await page.goto(BASE + '/project')
  await selectRow(`Clone ${stamp}`)
  await page.getByRole('group', { name: 'Selected projects management' }).getByRole('button', { name: 'Trash' }).click()
  await page.locator('.modal').getByRole('button', { name: /^confirm$/i }).click()
  await page.getByRole("link", { name: `Clone ${stamp}` }).waitFor({ state: 'detached' })
  await page.locator('button.ds-nav-page-switcher-item', { hasText: 'Trash' }).click()
  await page.getByRole("link", { name: `Clone ${stamp}` }).waitFor()
  await shot(page, 's1-07-trash-view')
  await selectRow(`Clone ${stamp}`)
  await page.getByRole('button', { name: 'Restore', exact: true }).first().click()
  await page.getByRole("link", { name: `Clone ${stamp}` }).waitFor({ state: 'detached' })
  await page.goto(BASE + '/project')
  await page.getByRole("link", { name: `Clone ${stamp}` }).waitFor()
  await shot(page, 's1-08-restored')
})
for (const zip of (process.env.ZIPS ?? 'sample-small.zip,sample-large.zip').split(',').filter(Boolean)) {
  const tooBig = fs.statSync(path.join(SAMPLES, zip)).size > MAX_UPLOAD
  await step(tooBig ? `upload zip ${zip} (> limit: expect visible rejection)` : `upload zip ${zip}`, async () => {
    await page.goto(BASE + '/project')
    await page.getByText(/^(Create a new project|New project)$/).first().click()
    await page.getByText('Existing project (.zip)', { exact: true }).click()
    const chooser = page.waitForEvent('filechooser')
    await page.locator('.modal').getByText(/select a \.zip file|browse/i).first().click()
    const fc = await chooser
    const t = Date.now()
    await fc.setFiles(path.join(SAMPLES, zip))
    const informer = page.locator('.uppy-Informer')
    const outcome = await Promise.race([
      page.waitForURL(/\/project\/[0-9a-f]{24}/, { timeout: 180000 }).then(() => 'opened'),
      informer.filter({ hasText: /exceeds|size|error/i }).waitFor({ timeout: 180000 }).then(() => 'informer'),
    ])
    if (outcome === 'informer') {
      const msg = await informer.innerText()
      await shot(page, `s1-09-upload-${zip}-rejected`)
      if (tooBig && /exceeds maximum allowed size/i.test(msg)) { console.log('  rejected as expected:', msg.replace(/\s+/g, ' ')); return }
      throw new Error('upload rejected client-side: ' + msg.replace(/\s+/g, ' '))
    }
    if (tooBig) throw new Error('zip larger than the limit was accepted — update MAX_UPLOAD_MB')
    try {
      await page.waitForURL(/\/project\/[0-9a-f]{24}/, { timeout: 180000 })
    } catch (e) {
      await shot(page, `s1-09-upload-${zip}-fail`)
      const msg = await page.locator('.modal').innerText().catch(() => '')
      throw new Error('upload did not open editor; modal says: ' + msg.replace(/\s+/g, ' ').slice(0, 300))
    }
    console.log(`  ${zip} upload+import took ${Date.now() - t} ms`)
    // every importable zip entry became a project file (same ignore rules as the importer)
    const expected = zipFileCount(path.join(SAMPLES, zip))
    const id = page.url().match(/project\/([0-9a-f]{24})/)[1]
    const ents = await api(page, 'GET', `/project/${id}/entities`)
    if (expected != null && ents.body.entities.length !== expected) {
      throw new Error(`imported ${ents.body.entities.length} files, zip has ${expected}`)
    }
    console.log(`  ${ents.body.entities.length} files imported`)
    await page.locator('.file-tree, [role=tree]').first().waitFor({ timeout: 60000 })
    await page.waitForTimeout(2000)
    await shot(page, `s1-09-upload-${zip}`)
  })
}
await step('delete permanently from trash', async () => {
  await page.goto(BASE + '/project')
  await selectRow(`Clone ${stamp}`)
  await page.getByRole('group', { name: 'Selected projects management' }).getByRole('button', { name: 'Trash' }).click()
  await page.locator('.modal').getByRole('button', { name: /^confirm$/i }).click()
  await page.locator('button.ds-nav-page-switcher-item', { hasText: 'Trash' }).click()
  await selectRow(`Clone ${stamp}`)
  await page.getByRole('button', { name: 'Delete', exact: true }).first().click()
  await page.locator('.modal').getByRole('button', { name: /^confirm$/i }).click()
  await page.getByRole('link', { name: `Clone ${stamp}` }).waitFor({ state: 'detached' })
  await page.reload()
  await page.waitForTimeout(1000)
  if (await page.getByRole('link', { name: `Clone ${stamp}` }).count()) throw new Error('still listed after delete')
  await shot(page, 's1-10-deleted')
})
summary([page])
await b.close()
