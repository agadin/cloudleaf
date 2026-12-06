// The steps of scripts/setup.mjs, with every side effect injected (wrangler runner, prompts, file IO, output)
// so the whole flow runs under test in --dry-run mode (scripts/test/setup-lib.test.mjs).
import {
  defaultValues,
  findD1,
  hasR2Bucket,
  parseSecretList,
  parseWhoami,
  PLACEHOLDER_D1,
  randomSecret as defaultRandomSecret,
  renderConfig,
  SECRET_NAMES,
  normaliseTeam,
} from './setup-lib.mjs'

export class SetupError extends Error {}

/**
 * @param {object} opts parsed flags (parseArgs)
 * @param {object} io
 * @param {(args: string[], o?: { input?: string, secret?: boolean, capture?: boolean, readOnly?: boolean }) => Promise<{ code: number, stdout: string }>} io.wrangler
 * @param {(question: string, def?: string) => Promise<string>} io.ask
 * @param {(line?: string) => void} io.log
 * @param {(p: string) => string} io.readFile  repo-relative
 * @param {(p: string, s: string, mode?: number) => void} io.writeFile  repo-relative
 * @param {(p: string) => boolean} io.exists  repo-relative
 * @param {() => string} [io.randomSecret]
 * @param {string} [io.nodeVersion]
 */
export async function runSetup(opts, io) {
  const { log } = io
  const dry = !!opts.dryRun
  const randomSecret = io.randomSecret ?? defaultRandomSecret
  const interactive = !opts.yes
  const major = Number((io.nodeVersion ?? process.versions.node).split('.')[0])
  if (major < 20) throw new SetupError(`Node 20 or newer is required (found ${io.nodeVersion ?? process.versions.node}).`)
  const template = io.readFile('wrangler.example.jsonc')

  if (opts.local) return localSetup(opts, io, template, randomSecret)

  log('Cloudleaf setup' + (dry ? ' — DRY RUN: commands are printed, nothing is created or written' : ''))
  log()

  // ---- choices
  const name = opts.name ?? (interactive ? await io.ask('Worker name (also the D1 database and R2 bucket name)', 'cloudleaf') : 'cloudleaf')
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw new SetupError('Name: lowercase letters, digits and dashes.')
  let domain = opts.domain ?? null
  let workersDev = opts.workersDev ?? null
  if (!domain && !workersDev) {
    if (!interactive) throw new SetupError('Pass --domain <host> (recommended) or --workers-dev <your workers.dev subdomain>.')
    domain = (await io.ask('Custom domain (e.g. latex.example.com; empty = use workers.dev)', '')).trim().toLowerCase() || null
    if (!domain) workersDev = (await io.ask('Your workers.dev subdomain (dashboard → Workers & Pages → your subdomain)', '')).trim() || null
    if (!domain && !workersDev) throw new SetupError('A custom domain or a workers.dev subdomain is required.')
  }
  let auth = opts.auth ?? (interactive ? await io.ask('Login: "access" (Cloudflare Access, recommended) or "password" (built-in)', 'access') : 'access')
  auth = auth.trim().toLowerCase()
  if (!['access', 'password'].includes(auth)) throw new SetupError('Login must be "access" or "password".')

  if (io.exists('wrangler.jsonc') && !opts.force) {
    throw new SetupError('wrangler.jsonc already exists. Re-run with --force to regenerate it (resources and existing secrets are reused).')
  }

  // ---- wrangler login + account
  log('== Cloudflare login')
  let accountId = opts.accountId ?? null
  if (dry) {
    await io.wrangler(['whoami', '--json'], { capture: true, readOnly: true })
    accountId ??= '<your-account-id>'
  } else {
    const who = await io.wrangler(['whoami', '--json'], { capture: true, readOnly: true })
    const me = who.code === 0 ? safeParse(parseWhoami, who.stdout) : null
    if (!me) throw new SetupError('Not logged in to Cloudflare. Run `npx wrangler login` and try again.')
    log(`Logged in${me.email ? ` as ${me.email}` : ''}.`)
    if (accountId) {
      if (!me.accounts.some(a => a.id === accountId)) throw new SetupError(`Account ${accountId} is not available to this login.`)
    } else if (me.accounts.length === 1) {
      accountId = me.accounts[0].id
    } else {
      const list = me.accounts.map(a => `  ${a.id}  ${a.name}`).join('\n')
      if (!interactive) throw new SetupError(`Several accounts are available; pass --account-id:\n${list}`)
      log(list)
      accountId = (await io.ask('Account id to use', me.accounts[0]?.id)).trim()
      if (!me.accounts.some(a => a.id === accountId)) throw new SetupError('Unknown account id.')
    }
    log(`Account: ${accountId}`)
    io.onAccount?.(accountId)
  }
  const values = defaultValues({ name, domain, workersDev, auth, accountId, sourceUrl: opts.sourceUrl })

  // ---- D1
  log()
  log('== D1 database')
  if (dry) {
    await io.wrangler(['d1', 'list', '--json'], { capture: true, readOnly: true })
    log(`(would reuse D1 database "${name}" if it exists, otherwise:)`)
    await io.wrangler(['d1', 'create', name])
    values.d1Id = '<database-id from `wrangler d1 list --json`>'
  } else {
    let id = findD1((await mustOk(io, ['d1', 'list', '--json'], { capture: true, readOnly: true })).stdout, name)
    if (id) log(`Reusing D1 database "${name}" (${id}).`)
    else {
      await mustOk(io, ['d1', 'create', name])
      id = findD1((await mustOk(io, ['d1', 'list', '--json'], { capture: true, readOnly: true })).stdout, name)
      if (!id) throw new SetupError('Created the D1 database but could not read its id back.')
      log(`Created D1 database "${name}" (${id}).`)
    }
    values.d1Id = id
  }

  // ---- R2
  log()
  log('== R2 bucket')
  if (dry) {
    await io.wrangler(['r2', 'bucket', 'list'], { capture: true, readOnly: true })
    log(`(would reuse R2 bucket "${name}" if it exists, otherwise:)`)
    await io.wrangler(['r2', 'bucket', 'create', name])
  } else {
    const list = await mustOk(io, ['r2', 'bucket', 'list'], { capture: true, readOnly: true })
    if (hasR2Bucket(list.stdout, name)) log(`Reusing R2 bucket "${name}".`)
    else {
      await mustOk(io, ['r2', 'bucket', 'create', name])
      log(`Created R2 bucket "${name}".`)
    }
  }

  // ---- Access
  if (auth === 'access') {
    log()
    log('== Cloudflare Access')
    values.accessTeam = opts.accessTeam ?? ''
    values.accessAud = opts.accessAud ?? ''
    if (!values.accessTeam || !values.accessAud) {
      for (const l of accessSteps(values.domain ?? `${name}.${workersDev}.workers.dev`)) log(l)
      if (interactive && !dry) {
        values.accessTeam = normaliseTeam(await io.ask('Access team domain (empty = fill in later)', values.accessTeam)) || ''
        const aud = (await io.ask('Application Audience (AUD) tag (empty = fill in later)', values.accessAud)).trim()
        values.accessAud = /^[0-9a-f]{32,128}$/.test(aud) ? aud : ''
      }
      if (!values.accessTeam || !values.accessAud) {
        log('Access is not configured yet: until ACCESS_TEAM_DOMAIN and ACCESS_AUD are set in wrangler.jsonc (then deploy),')
        log('the Worker refuses every request. Re-run with --force --access-team … --access-aud …, or edit wrangler.jsonc.')
      }
    }
  }

  // ---- config
  log()
  log('== wrangler.jsonc')
  const rendered = renderConfig(template, values)
  if (dry) {
    log('(would write wrangler.jsonc:)')
    for (const l of rendered.split('\n')) log('  | ' + l)
  } else {
    io.writeFile('wrangler.jsonc', rendered)
    log('Wrote wrangler.jsonc (gitignored; keep a private copy — it is your deployment config).')
  }

  // ---- secrets (generated here, piped to wrangler on stdin; never printed or written to disk)
  log()
  log('== Secrets')
  let existing = []
  if (dry) await io.wrangler(['secret', 'list', '--format', 'json'], { capture: true, readOnly: true })
  else {
    const r = await io.wrangler(['secret', 'list', '--format', 'json'], { capture: true, readOnly: true })
    existing = r.code === 0 ? parseSecretList(r.stdout) : []
  }
  for (const s of SECRET_NAMES) {
    if (existing.includes(s)) {
      log(`${s}: already set — kept (rotating it would make stored data unreadable).`)
      continue
    }
    await mustOk(io, ['secret', 'put', s], { input: dry ? '' : randomSecret(), secret: true })
  }
  let setupToken = null
  if (auth === 'password') {
    setupToken = dry ? null : randomSecret()
    await mustOk(io, ['secret', 'put', 'SETUP_TOKEN'], { input: setupToken ?? '', secret: true })
  }

  // ---- migrations
  log()
  log('== D1 migrations')
  await mustOk(io, ['d1', 'migrations', 'apply', name, '--remote'], { input: 'y\n' })

  // ---- deploy (optional)
  let deployed = false
  let deploy = opts.deploy
  if (deploy === undefined && interactive && !dry) {
    deploy = /^y/i.test(await io.ask('Deploy now? Needs frontend/dist built, upstream/overleaf-cep cloned and Docker running (y/N)', 'n'))
  }
  if (deploy) {
    log()
    log('== Deploy')
    await mustOk(io, ['deploy'])
    deployed = !dry
  }

  // ---- next steps
  log()
  for (const l of nextSteps({ values, auth, setupToken, dry, workersDev, deployed })) log(l)
  return { values, rendered, setupToken }
}

function safeParse(fn, s) {
  try {
    return fn(s)
  } catch {
    return null
  }
}

async function mustOk(io, args, o = {}) {
  const r = await io.wrangler(args, o)
  if (r.code !== 0) throw new SetupError(`\`wrangler ${args.join(' ')}\` failed (exit ${r.code}).`)
  return r
}

export function accessSteps(host) {
  return [
    'Protect the app with Cloudflare Access (Zero Trust dashboard, one time):',
    '  1. dash.cloudflare.com → Zero Trust → Access → Applications → Add an application → Self-hosted.',
    `  2. Application domain: ${host} (whole host, no path). Session duration: as you like (e.g. 1 month).`,
    '  3. Add a policy: Action "Allow", Include "Emails" → your email(s) (and collaborators later).',
    '  4. Identity: One-time PIN works out of the box; add GitHub/Google if you prefer.',
    '  5. Save, open the application → Overview: copy the "Application Audience (AUD) Tag".',
    '     Team domain: Zero Trust → Settings → Custom Pages, e.g. https://<team>.cloudflareaccess.com',
    '  Details: docs/AUTH.md.',
  ]
}

export function nextSteps({ values, auth, setupToken, dry, workersDev, deployed = false }) {
  const origin = values.appOrigin
  const out = ['== Next steps']
  if (deployed) out.push('1–3. Deployed.')
  else
    out.push(
      '1. Build the frontend:      (cd frontend && corepack enable && yarn install && yarn build)',
      '2. Compile image sources:   git clone https://github.com/yu-i-i/overleaf-cep upstream/overleaf-cep   (Docker must be running)',
      '3. Deploy:                  npx wrangler deploy',
    )
  if (values.domain) out.push(`   The custom domain ${values.domain} is attached on deploy (its zone must be in this account).`)
  else out.push(`   URL: ${origin}${workersDev ? ' (workers.dev must be enabled for your account)' : ''}`)
  if (auth === 'password') {
    out.push(`4. Open ${origin}/setup-admin and create the administrator with this one-time setup token:`)
    out.push(dry ? '     <generated when you run setup without --dry-run>' : `     ${setupToken}`)
    out.push('   (It only works while there is no administrator. Lost it? Re-run setup with --force, or `npx wrangler secret put SETUP_TOKEN`.)')
    out.push('   Then invite users from Settings → Account → Users.')
  } else {
    out.push(`4. Open ${origin} — Cloudflare Access asks you to log in.`)
  }
  out.push(
    '',
    '== Costs',
    '- Workers Paid plan ($5/month) is required: Durable Objects with SQLite storage and Containers are not on the Free plan.',
    '- The compile container (1 vCPU / 3 GiB) is billed only while awake; it sleeps after the idle timeout (Settings → Compiler).',
    '  Light use stays mostly inside the included allowance.',
    '- Workers AI: a few cents per hour of active AI use (Settings → Usage & costs shows estimates).',
    '- D1 / R2 / Durable Objects storage: typically pennies for personal use.',
    '',
    'Updating later: git pull, rebuild the frontend, `npx wrangler d1 migrations apply ' + values.d1Name + ' --remote`, `npx wrangler deploy`.',
    'Guide: docs/SETUP.md',
  )
  return out
}

/** --local: wrangler.jsonc with placeholders + .dev.vars for `wrangler dev`; no Cloudflare calls. */
async function localSetup(opts, io, template, randomSecret) {
  const { log } = io
  const auth = opts.auth ?? 'access'
  const values = defaultValues({ name: opts.name ?? 'cloudleaf', auth, sourceUrl: opts.sourceUrl })
  values.d1Id = PLACEHOLDER_D1
  values.workersDev = false
  const rendered = renderConfig(template, { ...values, accountId: null })
  if (io.exists('wrangler.jsonc') && !opts.force) log('wrangler.jsonc exists — kept (use --force to regenerate).')
  else if (opts.dryRun) log('(would write wrangler.jsonc for local development)')
  else {
    io.writeFile('wrangler.jsonc', rendered)
    log('Wrote wrangler.jsonc (local development; run setup without --local before deploying).')
  }
  let setupToken = null
  if (io.exists('.dev.vars')) log('.dev.vars exists — kept.')
  else {
    const lines = SECRET_NAMES.map(s => `${s}=${opts.dryRun ? '<random>' : randomSecret()}`)
    if (auth === 'password') {
      setupToken = opts.dryRun ? '<random>' : randomSecret()
      lines.push(`SETUP_TOKEN=${setupToken}`)
    } else {
      const email = opts.yes ? 'dev@localhost' : (await io.ask('Email of the local dev user (dev login, no password)', 'dev@localhost')).trim()
      lines.push(`DEV_USER_EMAIL=${email}`, 'ACCESS_AUD=')
    }
    if (opts.dryRun) log('(would write .dev.vars with random local secrets)')
    else {
      io.writeFile('.dev.vars', lines.join('\n') + '\n', 0o600)
      log('Wrote .dev.vars (gitignored, local secrets only).')
    }
  }
  log('')
  log('Local development:')
  log(`  npx wrangler d1 migrations apply ${values.d1Name} --local`)
  log('  npx wrangler dev --enable-containers=false      # compiles need Docker + --enable-containers')
  if (setupToken) log(`  then open http://localhost:8787/setup-admin — setup token: ${setupToken} (also in .dev.vars)`)
  return { values, rendered, setupToken }
}
