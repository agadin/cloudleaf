// Scenario 7: dashboard dropzone (OS file drag-and-drop on /project).
// Real OS drags can't be produced by Playwright, so drops are simulated by dispatching
// dragenter/dragover/drop with a DataTransfer built in the page: a real DataTransfer for zips and
// loose files, and a mock one whose items return mock FileSystemEntry trees for folders
// (webkitGetAsEntry can't be faked on a real DataTransfer). Sample bytes are served to the page
// through a Playwright route. Also checks the internal project → folder drag (real mouse drag)
// still works and never shows the overlay.
import { launch, newPage, shot, step, summary, api, BASE, REPO } from './lib.mjs'
import path from 'node:path'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const SAMPLES = process.env.SAMPLES_DIR || path.join(REPO, 'samples')
const ZIP = process.env.DROP_ZIP || 'sample-small.zip' // ≤ 20 MB: server-side import
const BIG_ZIP = process.env.DROP_BIG_ZIP || 'sample-large.zip' // > 20 MB: browser unzip (cancel test)
const DIR = process.env.DROP_DIR || 'sample-small'
const stamp = Date.now().toString(36)

const IGNORED_DIRS = ['__MACOSX', '.git', '.texpadtmp', '.R', '.venv', 'venv']
const ignoredFile = p => {
  const base = p.split('/').pop().toLowerCase()
  return (base.startsWith('.') && base !== '.latexmkrc') ||
    /\.(dvi|aux|log|toc|out|pdfsync|synctex|fdb_latexmk|fls|nlo|ind|glo|gls|glg|bbl|blg|doc|docx|gz|swp)$/.test(base)
}
/** Importable files in a zip (central directory; single top folder stripped like the importer). */
function zipPaths(file) {
  const buf = fs.readFileSync(file)
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const out = []
  for (let i = 0; i < count; i++) {
    const nameLen = buf.readUInt16LE(p + 28), extra = buf.readUInt16LE(p + 30), comment = buf.readUInt16LE(p + 32)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    if (!name.endsWith('/') && !name.split('/').some(x => IGNORED_DIRS.includes(x)) && !ignoredFile(name)) out.push(name)
    p += 46 + nameLen + extra + comment
  }
  const tops = new Set(out.map(x => x.split('/')[0]))
  const strip = tops.size === 1 && out.every(x => x.includes('/')) ? [...tops][0].length + 1 : 0
  return out.map(x => x.slice(strip)).sort()
}
/** Folder → {tree, paths} (tree leaves = sample URLs), with the dropzone's ignore rules. */
function dirTree(root, rel = '') {
  const tree = {}
  const paths = []
  for (const d of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name
    if (d.isDirectory()) {
      const sub = dirTree(root, r)
      tree[d.name] = sub.tree
      if (!(d.name.startsWith('.') || d.name === 'node_modules' || IGNORED_DIRS.includes(d.name))) paths.push(...sub.paths)
    } else {
      tree[d.name] = '/__samples/' + encodeURIComponent(path.relative(SAMPLES, path.join(root, r)))
      if (!ignoredFile(r)) paths.push(r)
    }
  }
  return { tree, paths: paths.sort() }
}

const b = await launch()
const { page } = await newPage(b)
await page.route('**/__samples/**', route => {
  const rel = decodeURIComponent(new URL(route.request().url()).pathname.replace(/^\/__samples\//, ''))
  const file = path.join(SAMPLES, rel)
  if (!file.startsWith(SAMPLES) || !fs.existsSync(file)) return route.fulfill({ status: 404 })
  return route.fulfill({ status: 200, body: fs.readFileSync(file), contentType: 'application/octet-stream' })
})

// Installs window.__drop(selector, specs, {phases}) in the page. spec:
//   {kind:'file', name, url? | text?, type?}  → real File
//   {kind:'dir', name, tree}                   → mock directory entry (leaves are URLs)
async function installDropHelper() {
  await page.evaluate(() => {
    const toFile = async s => {
      const blob = s.url ? await (await fetch(s.url)).blob() : new Blob([s.text ?? ''])
      return new File([blob], s.name, { type: s.type ?? '' })
    }
    const fileEntry = (name, url) => ({
      name, isFile: true, isDirectory: false,
      file: (ok, err) => toFile({ name, url }).then(ok, err),
    })
    const dirEntry = (name, tree) => ({
      name, isFile: false, isDirectory: true,
      createReader() {
        const kids = Object.entries(tree).map(([n, v]) => (typeof v === 'string' ? fileEntry(n, v) : dirEntry(n, v)))
        let done = false
        return { readEntries: ok => setTimeout(() => { ok(done ? [] : kids); done = true }) }
      },
    })
    window.__drop = async (selector, specs, phases = ['dragenter', 'dragover', 'drop']) => {
      const el = typeof selector === 'string' ? document.querySelector(selector) : selector
      if (!el) throw new Error('no drop target ' + selector)
      const hasDir = specs.some(s => s.kind === 'dir')
      let dt
      if (!hasDir) {
        dt = new DataTransfer()
        for (const s of specs) dt.items.add(await toFile(s))
      } else {
        const files = await Promise.all(specs.map(s => (s.kind === 'file' ? toFile(s) : null)))
        const items = specs.map((s, i) => ({
          kind: 'file',
          type: s.kind === 'file' ? (s.type ?? '') : '',
          getAsFile: () => files[i] ?? new File([], s.name),
          webkitGetAsEntry: () => (s.kind === 'dir' ? dirEntry(s.name, s.tree) : fileEntry(s.name, s.url)),
        }))
        dt = { types: ['Files'], items, files: files.filter(Boolean), dropEffect: 'none', effectAllowed: 'all' }
      }
      const r = el.getBoundingClientRect()
      for (const type of phases) {
        const init = { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + r.height / 2 }
        // a real DataTransfer goes in the init dict; the mock one (folders) is pinned on the event
        const ev = new DragEvent(type, hasDir ? init : { ...init, dataTransfer: dt })
        if (hasDir) Object.defineProperty(ev, 'dataTransfer', { value: dt })
        el.dispatchEvent(ev)
      }
    }
  })
}

/** Screenshot while the drag is "held" (the overlay hides 350 ms after the last dragover). */
async function shotHeld(name, selectorOrHandle, specs) {
  await page.evaluate(([t, specs]) => {
    window.__hold = setInterval(() => window.__drop(t, specs, ['dragover']), 100)
  }, [selectorOrHandle, specs])
  await page.waitForTimeout(250)
  await shot(page, name)
  await page.evaluate(() => clearInterval(window.__hold))
}

const rowSel = name => `xpath=//table//tr[.//td[contains(@class,'dash-cell-name')]//a[normalize-space(text())=${JSON.stringify(name)}]]`
async function rowEl(name) {
  const h = await page.locator(rowSel(name)).first().elementHandle()
  assert.ok(h, 'row ' + name)
  return h
}
async function entities(id) {
  const r = await api(page, 'GET', `/project/${id}/entities`)
  assert.equal(r.status, 200)
  return r.body.entities.map(e => e.path.replace(/^\//, '')).sort()
}
async function folders() {
  return (await api(page, 'GET', '/api/cloudleaf/folders')).body
}
/** Wait for the newest toast matching `title` to finish; returns {status, projectId, text}. */
async function toastResult(title, timeout = 120000) {
  const t = page.locator('[data-testid=cl-drop-toast]', { hasText: title }).last()
  await t.waitFor()
  await page.waitForFunction(
    el => !['queued', 'running'].includes(el.dataset.status),
    await t.elementHandle(),
    { timeout },
  )
  return { status: await t.getAttribute('data-status'), projectId: await t.getAttribute('data-project-id'), text: await t.innerText(), all: await t.textContent(), loc: t }
}
async function dismissAll() {
  const close = page.locator('.cl-drop-toast-close')
  while (await close.count()) await close.first().click()
}

let folderId, seedId, zipProjectId, dirProjectId
const zipName = ZIP.replace(/\.zip$/i, '')

await step('setup: dashboard, a folder and a seed project', async () => {
  await page.goto(BASE + '/project')
  const f = await api(page, 'POST', '/api/cloudleaf/folders', { name: `Drops ${stamp}` })
  assert.equal(f.status, 200, JSON.stringify(f.body))
  folderId = f.body.id
  const p = await api(page, 'POST', '/project/new', { projectName: `Seed ${stamp}`, template: 'none' })
  seedId = p.body.project_id
  await page.goto(BASE + '/project')
  await page.locator(rowSel(`Seed ${stamp}`)).waitFor()
  await installDropHelper()
})

await step('overlay appears for an OS file drag (page target) and goes away', async () => {
  await page.evaluate(() => window.__drop('.cl-main', [{ kind: 'file', name: 'x.tex', text: 'x' }], ['dragenter', 'dragover']))
  const ov = page.getByTestId('cl-dropzone-overlay')
  await ov.waitFor()
  assert.equal(await ov.getAttribute('data-target-kind'), 'page')
  assert.match(await page.getByTestId('cl-drop-live').innerText(), /Drop a \.zip, a folder or files to create a project/)
  await shotHeld('s7-01-overlay-page', '.cl-main', [{ kind: 'file', name: 'x.tex', text: 'x' }])
  await ov.waitFor({ state: 'detached', timeout: 3000 })
})

await step('overlay highlights a row for loose files and a sidebar folder', async () => {
  const row = await rowEl(`Seed ${stamp}`)
  await page.evaluate(r => window.__drop(r, [{ kind: 'file', name: 'x.tex', text: 'x' }], ['dragenter', 'dragover']), row)
  const ov = page.getByTestId('cl-dropzone-overlay')
  await ov.waitFor()
  assert.equal(await ov.getAttribute('data-target-kind'), 'row')
  assert.match(await page.getByTestId('cl-drop-live').innerText(), new RegExp(`add the files to “Seed ${stamp}”`))
  await page.locator('.cl-dropzone-target').waitFor()
  await shotHeld('s7-02-overlay-row', row, [{ kind: 'file', name: 'x.tex', text: 'x' }])
  // a zip over a row targets the page (zips always become projects)
  await page.evaluate(r => window.__drop(r, [{ kind: 'file', name: 'a.zip', text: 'PK', type: 'application/zip' }], ['dragover']), row)
  await page.waitForFunction(() => document.querySelector('[data-testid=cl-dropzone-overlay]')?.dataset.targetKind === 'page')
  await page.evaluate(id => window.__drop(`[data-cl-drop-folder="${id}"]`, [{ kind: 'file', name: 'x.tex', text: 'x' }], ['dragover']), folderId)
  await page.waitForFunction(() => document.querySelector('[data-testid=cl-dropzone-overlay]')?.dataset.targetKind === 'folder')
  assert.match(await page.getByTestId('cl-drop-live').innerText(), new RegExp(`in the folder “Drops ${stamp}”`))
  await shotHeld('s7-03-overlay-folder', `[data-cl-drop-folder="${folderId}"]`, [{ kind: 'file', name: 'x.tex', text: 'x' }])
  await ov.waitFor({ state: 'detached', timeout: 3000 })
})

await step('internal project → folder drag still works and shows no overlay', async () => {
  const row = page.locator(rowSel(`Seed ${stamp}`)).first()
  const target = page.locator(`[data-cl-drop-folder="${folderId}"]`)
  const rb = await row.locator('td.dash-cell-owner, td.dash-cell-date').first().boundingBox()
  const tb = await target.boundingBox()
  let overlaySeen = false
  await page.mouse.move(rb.x + 5, rb.y + rb.height / 2)
  await page.mouse.down()
  for (let i = 1; i <= 10; i++) {
    await page.mouse.move(rb.x + 5 + ((tb.x + 20 - rb.x - 5) * i) / 10, rb.y + rb.height / 2 + ((tb.y + tb.height / 2 - rb.y - rb.height / 2) * i) / 10)
    if (await page.getByTestId('cl-dropzone-overlay').count()) overlaySeen = true
  }
  await page.mouse.up()
  assert.equal(overlaySeen, false, 'overlay shown for an internal drag')
  await page.waitForFunction(async ({ seedId, folderId }) => {
    const r = await fetch('/api/cloudleaf/folders').then(r => r.json())
    return r.assignments[seedId] === folderId
  }, { seedId, folderId }, { timeout: 10000 })
  // move it back out so later row drops find it in "All projects"
  await api(page, 'POST', '/api/cloudleaf/folders/move-projects', { projectIds: [seedId], folderId: null })
  await page.goto(BASE + '/project')
  await installDropHelper()
})

await step(`zip dropped on the page → project with all files (${ZIP})`, async () => {
  await page.evaluate(zip => window.__drop('.cl-main', [{ kind: 'file', name: zip, url: '/__samples/' + encodeURIComponent(zip), type: 'application/zip' }]), ZIP)
  await page.locator('[data-testid=cl-drop-toast][data-status=running], [data-testid=cl-drop-toast][data-status=queued]').first().waitFor().catch(() => {})
  await shot(page, 's7-04-zip-progress')
  const r = await toastResult(ZIP)
  assert.equal(r.status, 'done', r.text)
  assert.match(r.text, /Open project/)
  zipProjectId = r.projectId
  assert.deepEqual(await entities(zipProjectId), zipPaths(path.join(SAMPLES, ZIP)))
  await page.locator(rowSel(zipName)).first().waitFor()
  assert.equal(await r.loc.locator('a.cl-drop-open').getAttribute('href'), `/project/${zipProjectId}`)
  assert.ok(!/\/project\/[0-9a-f]{24}/.test(page.url()), 'must not auto-navigate')
  await shot(page, 's7-05-zip-done')
})

await step('zip dropped on a sidebar folder → project lands in that folder', async () => {
  await dismissAll()
  await page.evaluate(({ zip, id }) => window.__drop(`[data-cl-drop-folder="${id}"]`, [{ kind: 'file', name: zip, url: '/__samples/' + encodeURIComponent(zip), type: 'application/zip' }]), { zip: ZIP, id: folderId })
  const r = await toastResult(ZIP)
  assert.equal(r.status, 'done', r.text)
  assert.match(r.text, new RegExp(`in “Drops ${stamp}”`))
  assert.equal((await folders()).assignments[r.projectId], folderId)
})

await step('folder dropped while a folder is selected → project named after it, full tree, in that folder', async () => {
  await dismissAll()
  await page.locator(`[data-cl-drop-folder="${folderId}"] .cl-folder-name`).click()
  await page.waitForURL(new RegExp(`folder=${folderId}`))
  const { tree, paths } = dirTree(path.join(SAMPLES, DIR))
  // add junk the walker must skip
  tree['.git'] = { HEAD: '/__samples/' + encodeURIComponent(ZIP) }
  tree['.DS_Store'] = '/__samples/' + encodeURIComponent(ZIP)
  tree['__MACOSX'] = { '._main.tex': '/__samples/' + encodeURIComponent(ZIP) }
  tree['main.aux'] = '/__samples/' + encodeURIComponent(ZIP)
  const name = `${DIR}`
  await page.evaluate(({ name, tree }) => window.__drop('.cl-main', [{ kind: 'dir', name, tree }]), { name, tree })
  const r = await toastResult(name)
  assert.equal(r.status, 'done', r.text)
  dirProjectId = r.projectId
  assert.match(r.text, /[4-9] ignored/) // .git/, .DS_Store, __MACOSX/, main.aux (+ any in the sample)
  assert.deepEqual(await entities(dirProjectId), paths)
  assert.equal((await folders()).assignments[dirProjectId], folderId)
  await page.locator(rowSel(name)).first().waitFor() // shown in the folder view
  await shot(page, 's7-06-folder-done')
})

await step('loose files on a project row → uploaded into its root, overwrite prompt for existing names', async () => {
  await dismissAll()
  const row = await rowEl(DIR)
  await page.evaluate(r => window.__drop(r, [
    { kind: 'file', name: 'main.tex', text: '\\documentclass{article}\\begin{document}dropped\\end{document}' },
    { kind: 'file', name: `extra-${'x'}.bib`, text: '@book{a, title={A}}' },
    { kind: 'file', name: '.DS_Store', text: 'junk' },
  ]), row)
  const modal = page.locator('#cl-drop-conflict-modal')
  await modal.waitFor()
  await modal.getByText('main.tex').waitFor()
  await page.waitForTimeout(400) // modal fade-in
  await shot(page, 's7-07-conflict-modal')
  await modal.getByRole('button', { name: 'Overwrite' }).click()
  const r = await toastResult(`→ ${DIR}`)
  assert.equal(r.status, 'done', r.text) // .DS_Store skipped and listed, not a failure
  assert.match(r.text, /2 files added · 1 ignored/)
  assert.match(r.all, /\.DS_Store: ignored/) // listed in the (collapsed) details
  const ents = await entities(dirProjectId)
  assert.ok(ents.includes('extra-x.bib'), ents.join(','))
  const docs = await api(page, 'GET', `/project/${dirProjectId}/entities`)
  assert.ok(docs.body.entities.some(e => e.path === '/main.tex'))
})

await step('loose files on a row with no clashes upload directly', async () => {
  await dismissAll()
  const row = await rowEl(DIR)
  await page.evaluate(r => window.__drop(r, [{ kind: 'file', name: 'notes.tex', text: 'notes' }]), row)
  const r = await toastResult(`→ ${DIR}`)
  assert.equal(r.status, 'done', r.text)
  assert.ok((await entities(dirProjectId)).includes('notes.tex'))
})

await step('loose files on empty space → "Create a new project from these N files"', async () => {
  await dismissAll()
  await page.locator('[data-testid=cl-nav-all]').click()
  await page.evaluate(() => window.__drop('.cl-main-header', [
    { kind: 'file', name: 'paper.tex', text: '\\documentclass{article}\n\\begin{document}Hi\\end{document}' },
    { kind: 'file', name: 'refs.bib', text: '@book{a, title={A}}' },
    { kind: 'file', name: 'paper.aux', text: 'aux' },
  ]))
  const modal = page.locator('#cl-drop-files-modal')
  await modal.waitFor()
  await modal.getByText('Create a new project from 2 files?').waitFor()
  assert.equal(await modal.locator('#cl-drop-project-name').inputValue(), 'paper')
  await modal.locator('#cl-drop-project-name').fill(`Loose ${stamp}`)
  await page.waitForTimeout(400)
  await shot(page, 's7-08-files-modal')
  await modal.getByRole('button', { name: 'Create project' }).click()
  const r = await toastResult(`Loose ${stamp}`)
  assert.equal(r.status, 'done', r.text) // paper.aux ignored and listed
  assert.match(r.text, /1 ignored/)
  assert.deepEqual(await entities(r.projectId), ['paper.tex', 'refs.bib'])
  const proj = await api(page, 'GET', `/project/${r.projectId}/entities`)
  assert.equal(proj.status, 200)
  await page.locator(rowSel(`Loose ${stamp}`)).first().waitFor()
  await shot(page, 's7-09-files-done')
})

await step('multiple zips + folders in one drop → several projects, no auto-navigation', async () => {
  await dismissAll()
  await page.evaluate(({ zip }) => window.__drop('.cl-main', [
    { kind: 'file', name: zip, url: '/__samples/' + encodeURIComponent(zip), type: 'application/zip' },
    { kind: 'dir', name: 'tiny-a', tree: { 'main.tex': '/__samples/sample-small/main.tex' } },
    { kind: 'dir', name: 'tiny-b', tree: { 'b.tex': '/__samples/sample-small/main.tex', sub: { 'c.tex': '/__samples/sample-small/main.tex' } } },
  ]), { zip: ZIP })
  for (const t of [ZIP, 'tiny-a', 'tiny-b']) {
    const r = await toastResult(t)
    assert.equal(r.status, 'done', `${t}: ${r.text}`)
  }
  assert.deepEqual(await entities((await toastResult('tiny-b')).projectId), ['b.tex', 'sub/c.tex'])
  assert.ok(page.url().endsWith('/project'), page.url())
  await shot(page, 's7-10-multi')
})

await step('errors: only ignored files; cancel removes the partial project', async () => {
  await dismissAll()
  await page.evaluate(() => window.__drop('.cl-main', [{ kind: 'file', name: '.DS_Store', text: 'x' }]))
  const r = await toastResult('.DS_Store')
  assert.equal(r.status, 'error')
  assert.match(r.text, /Nothing to import/)
  const big = path.join(SAMPLES, BIG_ZIP)
  if (fs.existsSync(big)) {
    const before = await api(page, 'GET', '/user/projects')
    // (a 100 MB body through page.route crashes the renderer, so this one goes through the
    // keyboard menu's file input, i.e. the same ingest path with a real File from disk)
    await page.getByTestId('cl-upload-files-input').setInputFiles(big)
    const t = page.locator('[data-testid=cl-drop-toast]', { hasText: BIG_ZIP }).last()
    await page.waitForFunction(el => el.dataset.status === 'running' && /File \d+ of/.test(el.innerText), await t.elementHandle(), { timeout: 60000 })
    await shot(page, 's7-11-big-zip-progress')
    await t.getByRole('button', { name: /^Cancel/ }).click()
    const c = await toastResult(BIG_ZIP)
    assert.equal(c.status, 'cancelled', c.text)
    await page.waitForTimeout(500)
    const after = await api(page, 'GET', '/user/projects')
    assert.equal(after.body.projects.length, before.body.projects.length, 'partial project removed')
  }
  await shot(page, 's7-12-errors')
})

await step('keyboard path: Upload menu → folder as a new project', async () => {
  await dismissAll()
  await page.locator('#cl-upload-menu-toggle').focus()
  await page.keyboard.press('Enter')
  await page.getByRole('menuitem', { name: /Folder as a new project/ }).waitFor()
  await shot(page, 's7-13-upload-menu')
  await page.keyboard.press('Escape')
  await page.getByTestId('cl-upload-folder-input').setInputFiles(path.join(SAMPLES, DIR))
  const r = await toastResult(DIR)
  assert.equal(r.status, 'done', r.text)
  assert.deepEqual(await entities(r.projectId), dirTree(path.join(SAMPLES, DIR)).paths)
})

await step('upload modal still works (dropzone stays out of its way)', async () => {
  await page.getByText(/^(Create a new project|New project)$/).first().click()
  await page.getByText('Existing project (.zip)', { exact: true }).click()
  await page.locator('#upload-project-modal').waitFor()
  await page.evaluate(() => window.__drop('#upload-project-modal .uppy-Dashboard-inner', [{ kind: 'file', name: 'x.tex', text: 'x' }], ['dragenter', 'dragover']))
  await page.waitForTimeout(200)
  assert.equal(await page.getByTestId('cl-dropzone-overlay').count(), 0)
  await page.keyboard.press('Escape')
})

summary([page])
await b.close()
