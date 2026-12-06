// Scenario 4: review panel (comments, replies, resolve/reopen, track changes accept/reject) + chat, live across two contexts.
import { launch, newPage, shot, step, summary, api, BASE } from './lib.mjs'
const stamp = Date.now().toString(36)
const b = await launch()
const A = await newPage(b, 'A'), B = await newPage(b, 'B')
const pa = A.page, pb = B.page
await pa.goto(BASE + '/project')
const pid = (await api(pa, 'POST', '/project/new', { projectName: `Review ${stamp}`, template: 'none' })).body.project_id
console.log('project', pid)
const docText = p => p.evaluate(() => document.querySelector('.cm-content').cmView.view.state.doc.toString())
async function select(p, needle) {
  await p.evaluate(needle => {
    const v = document.querySelector('.cm-content').cmView.view
    const i = v.state.doc.toString().indexOf(needle)
    if (i < 0) throw new Error('needle not found ' + needle)
    v.dispatch({ selection: { anchor: i, head: i + needle.length }, scrollIntoView: true }); v.focus()
  }, needle)
}
async function cursorAfter(p, needle) {
  await p.evaluate(needle => {
    const v = document.querySelector('.cm-content').cmView.view
    const i = v.state.doc.toString().indexOf(needle) + needle.length
    v.dispatch({ selection: { anchor: i } }); v.focus()
  }, needle)
}
const rp = p => p.locator('.review-panel-container, .review-panel-new, [class*=review-panel]').first()

await step('open project in A and B; add body text', async () => {
  await pa.goto(`${BASE}/project/${pid}`); await pa.locator('.cm-content').waitFor()
  await cursorAfter(pa, '\\section{Introduction}\n')
  await pa.keyboard.type('Alpha bravo charlie delta echo foxtrot golf hotel.\n')
  await pb.goto(`${BASE}/project/${pid}`); await pb.locator('.cm-content').waitFor()
  await pb.waitForFunction(() => document.querySelector('.cm-content').cmView.view.state.doc.toString().includes('golf hotel'))
})
await step('add comment (A) appears live in B', async () => {
  // the "Add comment" tooltip only reacts to user (mouse) selections
  await pa.locator('.cm-line', { hasText: 'Alpha bravo' }).getByText('charlie').first().dblclick().catch(async () => {
    await pa.locator('.cm-line', { hasText: 'Alpha bravo' }).first().dblclick()
  })
  await pa.getByRole('button', { name: /add comment/i }).first().click()
  await pa.locator('.review-panel-add-comment-editor').click()
  await pa.keyboard.type(`First comment ${stamp}`)
  await pa.getByRole('button', { name: /^comment$/i }).click()
  await pa.getByText(`First comment ${stamp}`).first().waitFor()
  // B: open review panel
  await pb.getByRole('tab', { name: /review panel/i }).or(pb.getByRole('button', { name: /review panel/i })).first().click()
  await pb.getByText(`First comment ${stamp}`).first().waitFor({ timeout: 15000 })
  await shot(pa, 's4-01-comment-A'); await shot(pb, 's4-01-comment-B')
})
await step('reply (B) appears live in A', async () => {
  const entry = pb.locator('.review-panel-entry', { hasText: `First comment ${stamp}` }).first()
  await entry.click()
  await entry.locator('[contenteditable=true], textarea').last().click()
  await pb.keyboard.type(`Reply from B ${stamp}`); await pb.keyboard.press('Enter')
  await pa.getByText(`Reply from B ${stamp}`).first().waitFor({ timeout: 15000 })
  await shot(pa, 's4-02-reply-A')
})
await step('resolve (A) → hidden in B; reopen → back in B', async () => {
  await pa.locator('.review-panel-entry', { hasText: `First comment ${stamp}` }).first().getByRole('button', { name: /^resolve/i }).click()
  await pb.getByText(`First comment ${stamp}`).first().waitFor({ state: 'hidden', timeout: 15000 })
  await shot(pb, 's4-03-resolved-B')
  await pa.getByRole('button', { name: /resolved comments/i }).first().click()
  await pa.getByText(`First comment ${stamp}`).first().waitFor()
  await shot(pa, 's4-04-resolved-list-A')
  await pa.getByRole('button', { name: /re-?open/i }).first().click()
  await pa.keyboard.press('Escape')
  await pb.getByText(`First comment ${stamp}`).first().waitFor({ timeout: 15000 })
  await shot(pb, 's4-05-reopened-B')
})
await step('track changes on (A); insert + delete show in B', async () => {
  await pa.locator('.review-mode-switcher-toggle-button').click()
  await pa.locator('.review-mode-switcher .dropdown-menu').getByText('Reviewing').first().click()
  await pa.locator('.review-mode-switcher-toggle-button.reviewing').waitFor()
  await cursorAfter(pa, 'golf hotel.')
  await pa.keyboard.type(' INSERTED-BY-A')
  await select(pa, 'bravo '); await pa.keyboard.press('Backspace')
  await pb.locator('.ol-cm-change-i', { hasText: 'INSERTED-BY-A' }).first().waitFor({ timeout: 15000 })
  await pb.locator('.ol-cm-change-d, .ol-cm-change-focus, [class*=change-d]').first().waitFor({ timeout: 15000 })
  await shot(pa, 's4-06-tracked-A'); await shot(pb, 's4-06-tracked-B')
})
await step('accept insert (B) / reject delete (B) reflected in A', async () => {
  const entries = pb.locator('.review-panel-entry-change, [class*=review-panel-entry]')
  await pb.getByRole('button', { name: /^accept/i }).first().waitFor({ timeout: 10000 })
  // Accept the insertion
  const ins = pb.locator('[class*=review-panel-entry]', { hasText: 'INSERTED-BY-A' }).first()
  await ins.getByRole('button', { name: /accept/i }).click()
  await pa.waitForFunction(() => !document.querySelector('.ol-cm-change-i'), null, { timeout: 15000 })
  // Reject the deletion → text restored
  const del = pb.locator('[class*=review-panel-entry]', { hasText: /bravo/ }).first()
  await del.getByRole('button', { name: /reject/i }).click()
  await pa.waitForFunction(() => document.querySelector('.cm-content').cmView.view.state.doc.toString().includes('Alpha bravo charlie'), null, { timeout: 15000 })
  const ta = await docText(pa), tb = await docText(pb)
  if (ta !== tb) throw new Error('docs differ after accept/reject')
  if (!ta.includes('golf hotel. INSERTED-BY-A')) throw new Error('accepted insert missing')
  await shot(pa, 's4-07-after-accept-reject-A')
})
await step('chat messages live', async () => {
  await pa.getByRole('tab', { name: /chat/i }).or(pa.getByRole('button', { name: /chat/i })).first().click()
  await pb.getByRole('tab', { name: /chat/i }).or(pb.getByRole('button', { name: /chat/i })).first().click()
  const box = pa.getByPlaceholder(/send a message/i)
  await box.fill(`Hello chat ${stamp}`); await box.press('Enter')
  await pb.getByText(`Hello chat ${stamp}`).waitFor({ timeout: 15000 })
  const boxB = pb.getByPlaceholder(/send a message/i)
  await boxB.fill(`Hi back ${stamp}`); await boxB.press('Enter')
  await pa.getByText(`Hi back ${stamp}`).waitFor({ timeout: 15000 })
  await shot(pa, 's4-08-chat-A'); await shot(pb, 's4-08-chat-B')
})
summary([pa, pb])
await b.close()
