// Scenario 8: project sharing in PASSWORD mode (two real accounts, two browser contexts).
// Owner (instance admin) invites a collaborator from the Share modal with "also let them create a Cloudleaf
// account" → copies the invite link → the collaborator signs up through that link and lands in the editor →
// live edits both ways → owner downgrades to Viewer (collaborator's editor turns read-only live) → owner
// removes access (collaborator is told and bounced to the dashboard; the project 404s) → owner re-invites the
// now-existing account as Viewer → "Join project" page → read-only editor.
//
// Needs a server with AUTH_MODE=password and a fresh D1 (or an existing admin = OWNER):
//   BASE_URL=http://localhost:8812 SHARING_CREDS=/path/creds.json node s8-sharing.mjs
// creds.json: {"setupToken": "...", "owner": {"email","password"}, "user": {"email","password"}}
// (Access mode can't be driven like this: the dev fallback signs every request in as one DEV_USER_EMAIL.)
import fs from 'node:fs'
import { launch, newPage, shot, step, summary, api, BASE } from './lib.mjs'

const creds = JSON.parse(fs.readFileSync(process.env.SHARING_CREDS || 'creds.json', 'utf8'))
const stamp = Date.now().toString(36)
// a fresh collaborator address per run (the signup path is only offered to addresses without an account)
creds.user.email = creds.user.email.replace('@', `+${stamp}@`)
const b = await launch()
const O = await newPage(b, 'owner'), U = await newPage(b, 'collab')
const po = O.page, pu = U.page
await U.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE })
await O.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE })
let pid, inviteLink

const docText = p => p.evaluate(() => document.querySelector('.cm-content').cmView.view.state.doc.toString())
const editable = p => p.evaluate(() => document.querySelector('.cm-content')?.getAttribute('contenteditable'))
async function endOfLine(p, n) {
  await p.evaluate(n => {
    const v = document.querySelector('.cm-content').cmView.view
    const line = v.state.doc.line(Math.min(n, v.state.doc.lines))
    v.dispatch({ selection: { anchor: line.to } })
    v.focus()
  }, n)
}
async function openShare(p) {
  await p.getByRole('button', { name: 'Share' }).first().click()
  await p.locator('.modal-dialog').waitFor()
}
async function closeModal(p) {
  await p.locator('.modal-dialog .modal-footer').getByRole('button', { name: 'Close' }).click()
  await p.locator('.modal-dialog').waitFor({ state: 'detached' })
}
async function memberRowSelect(p, email, option) {
  const row = p.locator('.modal-dialog form').filter({ hasText: email }).first()
  await row.locator('button.select-trigger, [aria-haspopup], button').first().click()
  await p.getByRole('option', { name: new RegExp(`^${option}`) }).first().click()
}

await step('owner signs in (setup-admin on a fresh instance)', async () => {
  await po.goto(BASE + '/project')
  if (po.url().includes('/setup-admin')) {
    await po.fill('#setup_token', creds.setupToken)
    await po.fill('#email', creds.owner.email)
    await po.fill('#first_name', 'Olivia')
    await po.fill('#last_name', 'Owner')
    await po.fill('#password', creds.owner.password)
    await po.fill('#password2', creds.owner.password)
    await po.click('button[type=submit]')
  } else if (po.url().includes('/login')) {
    await po.fill('#email', creds.owner.email)
    await po.fill('#password', creds.owner.password)
    await po.click('button[type=submit]')
  }
  await po.waitForURL(/\/project$/)
  pid = (await api(po, 'POST', '/project/new', { projectName: `Shared ${stamp}`, template: 'none' })).body.project_id
  if (!pid) throw new Error('no project')
  await po.goto(`${BASE}/project/${pid}`)
  await po.locator('.cm-content').waitFor({ timeout: 30000 })
})

await step('Share modal: no link sharing; invite with "also create an account"; copy invite link', async () => {
  await openShare(po)
  const modal = po.locator('.modal-dialog')
  if (await modal.getByText(/Turn on link sharing|Link sharing is/i).count()) throw new Error('link sharing offered')
  await modal.getByText('Also let them create a Cloudleaf account').click()
  await modal.locator('.add-collabs input').first().fill(creds.user.email)
  await modal.getByRole('button', { name: 'Invite' }).click()
  await modal.getByText(creds.user.email).waitFor()
  await modal.getByRole('button', { name: 'Copy invite link' }).click()
  const box = modal.locator('[data-testid=cloudleaf-invite-link]')
  await box.waitFor()
  inviteLink = await box.inputValue()
  if (!new RegExp(`/project/${pid}/invite/token/[0-9a-f]{48}$`).test(inviteLink)) throw new Error('link ' + inviteLink)
  const clip = await po.evaluate(() => navigator.clipboard.readText()).catch(() => '')
  console.log('  invite link', inviteLink.replace(/[0-9a-f]{48}$/, '<token>'), clip === inviteLink ? '(on clipboard)' : '(clipboard unavailable)')
  await shot(po, 's8-01-share-modal-invite-link')
  await closeModal(po)
})

await step('collaborator (no account yet) opens the link, creates an account, lands in the editor', async () => {
  await pu.goto(inviteLink)
  await pu.getByText('Join project').first().waitFor()
  await shot(pu, 's8-02-invite-page-signup')
  await pu.fill('#first_name', 'Carl')
  await pu.fill('#last_name', 'Collab')
  await pu.fill('#password', creds.user.password)
  await pu.fill('#password2', creds.user.password)
  await pu.getByRole('button', { name: 'Create account and join' }).click()
  await pu.waitForURL(new RegExp(`/project/${pid}$`))
  await pu.locator('.cm-content').waitFor({ timeout: 30000 })
  await pu.waitForTimeout(1500)
  if ((await editable(pu)) !== 'true') throw new Error('collaborator editor not editable')
})

await step('live edits both ways', async () => {
  await endOfLine(po, 1)
  await po.keyboard.type(' owner-was-here', { delay: 10 })
  await pu.waitForFunction(() => document.querySelector('.cm-content').cmView.view.state.doc.toString().includes('owner-was-here'), null, { timeout: 15000 })
  await endOfLine(pu, 1)
  await pu.keyboard.type(' collab-was-here', { delay: 10 })
  await po.waitForFunction(() => document.querySelector('.cm-content').cmView.view.state.doc.toString().includes('collab-was-here'), null, { timeout: 15000 })
  await shot(po, 's8-03-owner-sees-collab-edit')
  await shot(pu, 's8-03-collab-sees-owner-edit')
})

await step('owner downgrades to Viewer → collaborator editor turns read-only live', async () => {
  await openShare(po)
  await po.locator('.modal-dialog').getByText(creds.user.email).waitFor()
  await memberRowSelect(po, creds.user.email, 'Viewer')
  await po.waitForTimeout(500)
  await shot(po, 's8-04-owner-sets-viewer')
  await closeModal(po)
  await pu.waitForFunction(() => document.querySelector('.cm-content')?.getAttribute('contenteditable') === 'false', null, { timeout: 30000 })
  const before = await docText(pu)
  await pu.locator('.cm-content').click()
  await pu.keyboard.type('nope')
  await pu.waitForTimeout(500)
  if ((await docText(pu)) !== before) throw new Error('read-only editor accepted typing')
  await shot(pu, 's8-05-collab-read-only')
  // owner edits still arrive
  await endOfLine(po, 1)
  await po.keyboard.type(' after-downgrade', { delay: 10 })
  await pu.waitForFunction(() => document.querySelector('.cm-content').cmView.view.state.doc.toString().includes('after-downgrade'), null, { timeout: 15000 })
})

await step('owner removes access → collaborator is told, bounced, and the project 404s', async () => {
  await openShare(po)
  await memberRowSelect(po, creds.user.email, 'Remove access')
  await po.locator('.modal-dialog').getByRole('button', { name: 'Confirm' }).click()
  await po.locator('.modal-dialog').getByText(creds.user.email).waitFor({ state: 'detached', timeout: 15000 })
  await closeModal(po)
  await pu.getByText('Removed from project').first().waitFor({ timeout: 20000 })
  await shot(pu, 's8-06-collab-removed')
  await pu.waitForURL(/\/project$/, { timeout: 20000 })
  const list = await api(pu, 'POST', '/api/project', {})
  if (list.body.projects.some(p => p.id === pid)) throw new Error('still listed')
  const r = await pu.goto(`${BASE}/project/${pid}`)
  if (r.status() !== 404) throw new Error('project status ' + r.status())
})

await step('re-invite the existing account as Viewer → "Join project" page → read-only editor; dashboard shows it shared', async () => {
  await po.goto(`${BASE}/project/${pid}`)
  await po.locator('.cm-content').waitFor({ timeout: 30000 })
  const inv = await api(po, 'POST', `/project/${pid}/invite`, { email: creds.user.email, privileges: 'readOnly' })
  const link = await api(po, 'GET', `/project/${pid}/invite/${inv.body.invite._id}/link`)
  await pu.goto(link.body.url)
  await pu.getByRole('button', { name: 'Join project' }).waitFor()
  await shot(pu, 's8-07-join-page')
  await pu.getByRole('button', { name: 'Join project' }).click()
  await pu.waitForURL(new RegExp(`/project/${pid}$`))
  await pu.locator('.cm-content').waitFor({ timeout: 30000 })
  await pu.waitForFunction(() => document.querySelector('.cm-content')?.getAttribute('contenteditable') === 'false', null, { timeout: 30000 })
  await pu.goto(`${BASE}/project`)
  await pu.getByText(`Shared ${stamp}`).first().waitFor({ timeout: 15000 })
  await shot(pu, 's8-08-collab-dashboard')
})

await b.close()
summary([po, pu])
