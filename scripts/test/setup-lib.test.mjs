// Unit tests for scripts/setup.mjs's pure parts and its dry-run flow.  Run: node --test scripts/test/
import { strict as assert } from 'node:assert'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { defaultValues, extractValues, findD1, hasR2Bucket, normaliseTeam, parseArgs, parseJsonc, parseSecretList, parseWhoami, renderConfig } from '../lib/setup-lib.mjs'
import { runSetup, SetupError } from '../lib/setup-flow.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const template = readFileSync(resolve(repo, 'wrangler.example.jsonc'), 'utf8')

test('parseArgs: flags, values, --k=v, validation', () => {
  const { opts, errors } = parseArgs(['--yes', '--name', 'my-cl', '--domain=https://Latex.Example.com/', '--auth', 'password', '--dry-run'])
  assert.deepEqual(errors, [])
  assert.equal(opts.yes, true)
  assert.equal(opts.dryRun, true)
  assert.equal(opts.name, 'my-cl')
  assert.equal(opts.domain, 'latex.example.com')
  assert.equal(opts.auth, 'password')
  assert.deepEqual(parseArgs(['-y', '-h']).opts.help, true)

  assert.match(parseArgs(['--auth', 'oauth']).errors[0], /access or password/)
  assert.match(parseArgs(['--name', 'Bad_Name']).errors[0], /--name/)
  assert.match(parseArgs(['--domain', 'not a domain']).errors[0], /--domain/)
  assert.match(parseArgs(['--domain', 'a.example.com', '--workers-dev', 'me']).errors[0], /either/)
  assert.match(parseArgs(['--bogus']).errors[0], /unknown option/)
  assert.match(parseArgs(['--name']).errors[0], /needs a value/)
  assert.match(parseArgs(['--name', '--yes']).errors[0], /needs a value/)
  assert.match(parseArgs(['--account-id', 'xyz']).errors[0], /32 hex/)
  assert.equal(parseArgs(['--access-team', 'myteam']).opts.accessTeam, 'https://myteam.cloudflareaccess.com')
})

test('normaliseTeam', () => {
  assert.equal(normaliseTeam('myteam'), 'https://myteam.cloudflareaccess.com')
  assert.equal(normaliseTeam('https://MyTeam.cloudflareaccess.com/'), 'https://myteam.cloudflareaccess.com')
  assert.equal(normaliseTeam(''), '')
  assert.equal(normaliseTeam('https://x y'), '')
})

test('renderConfig: custom domain, password mode', () => {
  const v = { ...defaultValues({ name: 'tex', domain: 'tex.example.org', auth: 'password', accountId: 'a'.repeat(32) }), d1Id: '11111111-2222-3333-4444-555555555555' }
  const out = renderConfig(template, v)
  const cfg = parseJsonc(out)
  assert.equal(cfg.name, 'tex')
  assert.equal(cfg.account_id, 'a'.repeat(32))
  assert.deepEqual(cfg.routes, [{ pattern: 'tex.example.org', custom_domain: true }])
  assert.equal(cfg.workers_dev, false)
  assert.equal(cfg.d1_databases[0].database_name, 'tex')
  assert.equal(cfg.d1_databases[0].database_id, '11111111-2222-3333-4444-555555555555')
  assert.equal(cfg.r2_buckets[0].bucket_name, 'tex')
  assert.equal(cfg.vars.APP_ORIGIN, 'https://tex.example.org')
  assert.equal(cfg.vars.AUTH_MODE, 'password')
  assert.equal(cfg.vars.ACCESS_AUD, '')
  assert.equal(cfg.vars.DEV_USER_EMAIL, '')
  // DO binding names untouched by the top-level "name" replacement
  assert.deepEqual(cfg.durable_objects.bindings.map(b => b.name), ['PROJECT_DO', 'COMPILER_DO', 'GITSYNC_DO', 'BACKUP_DO'])
  assert.match(out, /\/\/ setup: --name/) // comments preserved
})

test('renderConfig: workers.dev (no routes), Access values, no account id', () => {
  const v = { ...defaultValues({ name: 'cl', workersDev: 'me', accessTeam: 'https://t.cloudflareaccess.com', accessAud: 'ab'.repeat(32) }), d1Id: 'x' }
  const cfg = parseJsonc(renderConfig(template, v))
  assert.equal(cfg.routes, undefined)
  assert.equal(cfg.workers_dev, true)
  assert.equal(cfg.account_id, undefined)
  assert.equal(cfg.vars.APP_ORIGIN, 'https://cl.me.workers.dev')
  assert.equal(cfg.vars.ACCESS_TEAM_DOMAIN, 'https://t.cloudflareaccess.com')
  assert.equal(cfg.vars.ACCESS_AUD, 'ab'.repeat(32))
  assert.equal(cfg.vars.AUTH_MODE, 'access')
})

test('renderConfig refuses a template that drifted (missing key)', () => {
  assert.throws(() => renderConfig(template.replace(/"SOURCE_URL"[^\n]*\n/, ''), defaultValues({ domain: 'a.example.com' })), /SOURCE_URL/)
})

test('the example template is the real config minus the deployment values (no drift)', { skip: !existsSync(resolve(repo, 'wrangler.jsonc')) && 'no wrangler.jsonc (public tree)' }, () => {
  const real = parseJsonc(readFileSync(resolve(repo, 'wrangler.jsonc'), 'utf8'))
  const rendered = parseJsonc(renderConfig(template, extractValues(real)))
  // DEV_USER_EMAIL is the only var allowed to differ (must be empty in both for deploys)
  assert.equal(real.vars.DEV_USER_EMAIL, '')
  assert.deepEqual(rendered, real)
})

test('the example template contains no personal deployment values', () => {
  const v = extractValues(parseJsonc(template))
  assert.equal(v.accountId, '0'.repeat(32))
  assert.equal(v.d1Id, '00000000-0000-0000-0000-000000000000')
  assert.equal(v.domain, 'cloudleaf.example.com')
  assert.equal(v.accessTeam, '')
  assert.equal(v.accessAud, '')
})

test('wrangler output parsers', () => {
  assert.deepEqual(parseWhoami(JSON.stringify({ loggedIn: true, email: 'u@x', accounts: [{ id: '1', name: 'A' }] })), { email: 'u@x', accounts: [{ id: '1', name: 'A' }] })
  assert.equal(parseWhoami(JSON.stringify({ loggedIn: false })), null)
  assert.equal(findD1(JSON.stringify([{ name: 'other', uuid: 'u1' }, { name: 'cloudleaf', uuid: 'u2' }]), 'cloudleaf'), 'u2')
  assert.equal(findD1('[]', 'cloudleaf'), null)
  assert.equal(hasR2Bucket('Listing buckets...\nname:           cloudleaf\ncreation_date:  2026\n\nname: other\n', 'cloudleaf'), true)
  assert.equal(hasR2Bucket('name: cloudleaf-old\n', 'cloudleaf'), false)
  assert.deepEqual(parseSecretList('[{"name":"SIGNING_KEY","type":"secret_text"}]'), ['SIGNING_KEY'])
  assert.deepEqual(parseSecretList('not json'), [])
})

// ---------------------------------------------------------------------------
// Flow (fake wrangler)

function fakeIo({ files = {}, responses = {}, answers = [] } = {}) {
  const calls = []
  const logs = []
  const written = {}
  const secrets = []
  const io = {
    nodeVersion: '20.11.0',
    readFile: p => (p === 'wrangler.example.jsonc' ? template : files[p]),
    writeFile: (p, s) => (written[p] = s),
    exists: p => p in files,
    log: (l = '') => logs.push(l),
    ask: async () => answers.shift() ?? '',
    randomSecret: () => {
      const s = `SECRET-${secrets.length}-${Math.random().toString(36).slice(2)}`
      secrets.push(s)
      return s
    },
    wrangler: async (args, o = {}) => {
      calls.push({ args, input: o.input, secret: !!o.secret })
      const key = args.slice(0, 2).join(' ')
      const r = responses[key]
      return typeof r === 'function' ? r(args) : r ?? { code: 0, stdout: '' }
    },
  }
  return { io, calls, logs, written, secrets }
}

test('dry run: prints the plan, calls only through the runner, writes nothing, reveals no secret', async () => {
  const { io, calls, logs, written, secrets } = fakeIo()
  const { opts } = parseArgs(['--dry-run', '--yes', '--name', 'cl', '--domain', 'cl.example.com', '--auth', 'password', '--deploy'])
  await runSetup(opts, io)
  assert.deepEqual(written, {})
  assert.deepEqual(secrets, [])
  const cmds = calls.map(c => c.args.join(' '))
  assert.deepEqual(cmds, [
    'whoami --json',
    'd1 list --json',
    'd1 create cl',
    'r2 bucket list',
    'r2 bucket create cl',
    'secret list --format json',
    'secret put SIGNING_KEY',
    'secret put GITHUB_TOKEN_KEY',
    'secret put BACKUP_KEY_WRAP',
    'secret put AI_KEY_SECRET',
    'secret put SETUP_TOKEN',
    'd1 migrations apply cl --remote',
    'deploy',
  ])
  assert.ok(calls.filter(c => c.args[1] === 'put').every(c => c.secret && c.input === ''))
  const out = logs.join('\n')
  assert.match(out, /DRY RUN/)
  assert.match(out, /"pattern": "cl\.example\.com"/)
  assert.match(out, /\/setup-admin/)
  assert.match(out, /\$5\/month/)
})

test('real flow (fake wrangler): reuses resources, keeps existing secrets, pipes new ones on stdin only', async () => {
  const { io, calls, logs, written, secrets } = fakeIo({
    responses: {
      'whoami --json': { code: 0, stdout: JSON.stringify({ loggedIn: true, email: 'me@example.com', accounts: [{ id: 'f'.repeat(32), name: 'Me' }] }) },
      'd1 list': { code: 0, stdout: JSON.stringify([{ name: 'cloudleaf', uuid: 'abcd-uuid' }]) },
      'r2 bucket': args => (args[2] === 'list' ? { code: 0, stdout: 'name: cloudleaf\n' } : { code: 0, stdout: '' }),
      'secret list': { code: 0, stdout: JSON.stringify([{ name: 'GITHUB_TOKEN_KEY' }]) },
    },
  })
  const { opts } = parseArgs(['--yes', '--domain', 'cl.example.com', '--auth', 'password'])
  const res = await runSetup(opts, io)
  const cmds = calls.map(c => c.args.join(' '))
  assert.ok(!cmds.includes('d1 create cloudleaf'))
  assert.ok(!cmds.includes('r2 bucket create cloudleaf'))
  assert.ok(!cmds.includes('secret put GITHUB_TOKEN_KEY')) // never rotated
  const puts = calls.filter(c => c.args[1] === 'put')
  assert.deepEqual(puts.map(c => c.args[2]), ['SIGNING_KEY', 'BACKUP_KEY_WRAP', 'AI_KEY_SECRET', 'SETUP_TOKEN'])
  assert.deepEqual(puts.map(c => c.input), secrets)
  const cfg = parseJsonc(written['wrangler.jsonc'])
  assert.equal(cfg.account_id, 'f'.repeat(32))
  assert.equal(cfg.d1_databases[0].database_id, 'abcd-uuid')
  // only the setup token is shown (once, in the next steps); the other secrets never appear
  const out = logs.join('\n')
  assert.ok(out.includes(res.setupToken))
  for (const s of secrets.filter(s => s !== res.setupToken)) assert.ok(!out.includes(s) && !written['wrangler.jsonc'].includes(s))
})

test('stops cleanly: not logged in, existing config without --force, several accounts without --account-id', async () => {
  const notLogged = fakeIo({ responses: { 'whoami --json': { code: 1, stdout: '' } } })
  await assert.rejects(runSetup(parseArgs(['--yes', '--domain', 'a.example.com']).opts, notLogged.io), SetupError)
  const exists = fakeIo({ files: { 'wrangler.jsonc': '{}' } })
  await assert.rejects(runSetup(parseArgs(['--yes', '--domain', 'a.example.com']).opts, exists.io), /--force/)
  const multi = fakeIo({ responses: { 'whoami --json': { code: 0, stdout: JSON.stringify({ loggedIn: true, accounts: [{ id: '1'.repeat(32), name: 'A' }, { id: '2'.repeat(32), name: 'B' }] }) } } })
  await assert.rejects(runSetup(parseArgs(['--yes', '--domain', 'a.example.com']).opts, multi.io), /--account-id/)
  const noTarget = fakeIo()
  await assert.rejects(runSetup(parseArgs(['--yes']).opts, noTarget.io), /--domain/)
  await assert.rejects(runSetup(parseArgs(['--yes', '--domain', 'a.example.com']).opts, { ...noTarget.io, nodeVersion: '18.0.0' }), /Node 20/)
})

test('--local writes a placeholder config and .dev.vars without calling wrangler', async () => {
  const { io, calls, written } = fakeIo()
  await runSetup(parseArgs(['--local', '--yes', '--auth', 'password']).opts, io)
  assert.equal(calls.length, 0)
  const cfg = parseJsonc(written['wrangler.jsonc'])
  assert.equal(cfg.account_id, undefined)
  assert.equal(cfg.routes, undefined)
  assert.equal(cfg.vars.AUTH_MODE, 'password')
  assert.match(written['.dev.vars'], /^SIGNING_KEY=.+\nGITHUB_TOKEN_KEY=.+\nBACKUP_KEY_WRAP=.+\nAI_KEY_SECRET=.+\nSETUP_TOKEN=.+\n$/)
})
