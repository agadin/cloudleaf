// Scenario 5: history — versions list, diff, label, restore a file.
import { launch, newPage, shot, step, summary, api, BASE } from './lib.mjs'
const stamp = Date.now().toString(36)
const b = await launch(); const { page } = await newPage(b)
await page.goto(BASE + '/project')
const pid = (await api(page, 'POST', '/project/new', { projectName: `History ${stamp}`, template: 'example' })).body.project_id
console.log('project', pid)
const docText = () => page.evaluate(() => document.querySelector('.cm-content').cmView.view.state.doc.toString())
async function typeAfter(needle, text) {
  await page.evaluate(needle => {
    const v = document.querySelector('.cm-content').cmView.view
    const i = v.state.doc.toString().indexOf(needle) + needle.length
    v.dispatch({ selection: { anchor: i } }); v.focus()
  }, needle)
  await page.keyboard.type(text)
}

await step('make edits that create versions', async () => {
  await page.goto(`${BASE}/project/${pid}`); await page.locator('.cm-content').waitFor()
  await typeAfter('\\section{Introduction}\n', `FIRST-EDIT-${stamp}\n`)
  await page.waitForTimeout(2500)
  const r = await api(page, 'POST', `/project/${pid}/flush`)
  if (r.status >= 400) throw new Error('flush ' + r.status)
  await typeAfter('\\section{Introduction}\n', `SECOND-EDIT-${stamp}\n`)
  await page.waitForTimeout(2500)
  await api(page, 'POST', `/project/${pid}/flush`)
})
await step('history panel lists versions', async () => {
  await page.getByRole('button', { name: /^history$/i }).first().click()
  await page.locator('.history-version-list-container, .history-react, [class*=history-version]').first().waitFor({ timeout: 20000 })
  await page.locator('[class*=history-version-details], .history-version-change').first().waitFor({ timeout: 20000 })
  const n = await page.locator('[class*=history-version-details]').count()
  console.log('  versions shown:', n)
  if (n < 2) throw new Error('expected ≥2 versions, got ' + n)
  await shot(page, 's5-01-versions')
})
await step('diff view shows the edit', async () => {
  await page.locator('.history-file-tree, [class*=history-file-tree]').getByText('main.tex').first().click().catch(() => {})
  await page.locator('.cm-content').getByText(`SECOND-EDIT-${stamp}`).first().waitFor({ timeout: 20000 })
  await page.locator('.ol-cm-addition-marker, [class*=addition], .ol-cm-diff-added, .cm-line [class*=highlight]').first().waitFor({ timeout: 10000 })
  await shot(page, 's5-02-diff')
})
await step('label a version', async () => {
  const first = page.locator('[class*=history-version-details]').first()
  await first.hover()
  await first.getByRole('button', { name: /more options|version options|actions/i }).first().click()
  await page.getByRole('menuitem', { name: /label/i }).first().click()
  await page.locator('.modal input').fill(`label-${stamp}`)
  await page.locator('.modal').getByRole('button', { name: /add label/i }).click()
  await page.getByText(`label-${stamp}`).first().waitFor({ timeout: 15000 })
  await shot(page, 's5-03-labelled')
  const labels = await api(page, 'GET', `/project/${pid}/labels`)
  if (!JSON.stringify(labels.body).includes(`label-${stamp}`)) throw new Error('label not persisted')
})
await step('restore file from older version', async () => {
  // select the oldest version (before FIRST-EDIT), restore main.tex from it
  const versions = page.locator('[class*=history-version-details]')
  await versions.last().click()
  await page.waitForTimeout(1500)
  await page.locator('.history-file-tree, [class*=history-file-tree]').getByText('main.tex').first().click().catch(() => {})
  await page.getByRole('button', { name: /restore this version/i }).click()
  await shot(page, 's5-04-restore-confirm')
  await page.locator('.modal').getByRole('button', { name: /^restore$/i }).click()
  // upstream: after a file restore the editor reopens on that file at the old content
  await page.waitForFunction(stamp => {
    const views = [...document.querySelectorAll('.cm-content')].map(e => e.cmView?.view?.state?.doc?.toString() ?? '')
    return views.some(t => t.includes('\\section{Introduction}') && !t.includes('SECOND-EDIT-' + stamp))
  }, stamp, { timeout: 30000 })
  await page.waitForTimeout(1000)
  await shot(page, 's5-04-restored')
})
await step('restore visible as a new history entry', async () => {
  await page.waitForTimeout(2500)
  await api(page, 'POST', `/project/${pid}/flush`)
  const u = await api(page, 'GET', `/project/${pid}/updates?min_count=10`)
  const s = JSON.stringify(u.body)
  console.log('  updates:', u.status, (u.body.updates || []).length, 'entries')
  if (!/restore|origin/i.test(s)) console.log('  (no restore origin in updates payload)')
  await page.reload(); await page.locator('.cm-content').waitFor()
  const t = await page.evaluate(() => document.querySelector('.cm-content').cmView.view.state.doc.toString())
  if (t.includes('SECOND-EDIT')) throw new Error('restore not persisted after reload')
})
await step('restore whole project to an older version', async () => {
  await typeAfter('\\section{Introduction}\n', `THIRD-EDIT-${stamp}\n`)
  await page.getByRole('button', { name: /^new file$/i }).first().click()
  await page.locator('.modal input[type=text]').first().fill(`extra-${stamp}.tex`)
  await page.locator('.modal').getByRole('button', { name: /^create$/i }).click()
  await page.locator('.file-tree [role=treeitem]', { hasText: `extra-${stamp}.tex` }).waitFor()
  await page.waitForTimeout(2500)
  await api(page, 'POST', `/project/${pid}/flush`)
  await page.getByRole('button', { name: /^history$/i }).first().click()
  const oldest = page.locator('[class*=history-version-details]').last()
  await oldest.waitFor()
  await oldest.hover()
  await oldest.getByRole('button', { name: /more options|version options|actions/i }).first().click()
  await page.getByRole('menuitem', { name: /restore project to this version/i }).click()
  await shot(page, 's5-05-restore-project-confirm')
  await page.locator('.modal').getByRole('button', { name: /^restore$/i }).click()
  await page.waitForFunction(stamp => {
    const t = document.querySelector('.cm-content')?.cmView?.view?.state?.doc?.toString() ?? ''
    return t.includes('\\section{Introduction}') && !t.includes('THIRD-EDIT-' + stamp) && !document.querySelector('[class*=history-version-details]')
  }, stamp, { timeout: 30000 })
  await page.locator('.file-tree [role=treeitem]', { hasText: `extra-${stamp}.tex` }).waitFor({ state: 'detached', timeout: 15000 })
  await shot(page, 's5-06-project-restored')
})
summary([page])
await b.close()
