// Pure helpers of scripts/setup.mjs (unit-tested in scripts/test/setup-lib.test.mjs): argument parsing,
// JSONC handling, rendering wrangler.jsonc from wrangler.example.jsonc, and the setup step runner.
// No dependencies beyond Node 20+.
import { randomBytes } from 'node:crypto'

export const SECRET_NAMES = ['SIGNING_KEY', 'GITHUB_TOKEN_KEY', 'BACKUP_KEY_WRAP', 'AI_KEY_SECRET']
export const PLACEHOLDER_ACCOUNT = '00000000000000000000000000000000'
export const PLACEHOLDER_D1 = '00000000-0000-0000-0000-000000000000'

// ---------------------------------------------------------------------------
// JSONC

/** JSONC → JSON: drops line and block comments and trailing commas, leaving string contents alone. */
export function stripJsonc(src) {
  let out = ''
  let i = 0
  let inStr = false
  while (i < src.length) {
    const ch = src[i]
    if (inStr) {
      out += ch
      if (ch === '\\') { out += src[i + 1] ?? ''; i += 2; continue }
      if (ch === '"') inStr = false
      i++
      continue
    }
    if (ch === '"') { inStr = true; out += ch; i++; continue }
    if (ch === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue }
    if (ch === '/' && src[i + 1] === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue }
    if (ch === ',') {
      let j = i + 1
      while (j < src.length && /\s/.test(src[j])) j++
      if (src[j] === '}' || src[j] === ']') { i++; continue }
    }
    out += ch
    i++
  }
  return out
}

export const parseJsonc = src => JSON.parse(stripJsonc(src))

// ---------------------------------------------------------------------------
// Arguments

export const USAGE = `Usage: node scripts/setup.mjs [options]

Creates (or reuses) the Cloudflare resources for a Cloudleaf instance, writes wrangler.jsonc from
wrangler.example.jsonc, stores generated secrets with \`wrangler secret put\`, and applies the D1 migrations.

  --name <name>            Worker name; also the D1 database and R2 bucket name (default: cloudleaf)
  --domain <host>          Custom domain, e.g. latex.example.com (zone must be in your Cloudflare account)
  --workers-dev <sub>      No custom domain: deploy on <name>.<sub>.workers.dev (your workers.dev subdomain)
  --auth access|password   Login system (default: access = Cloudflare Access; password = built-in login)
  --account-id <id>        Cloudflare account to use (needed when your login has several accounts)
  --access-team <url>      Access team domain, e.g. https://myteam.cloudflareaccess.com (auth=access)
  --access-aud <tag>       Access application AUD tag (auth=access)
  --source-url <url>       Public source repository link shown to users (AGPL §13)
  --deploy                 Finish with \`wrangler deploy\` (needs frontend/dist built, upstream/overleaf-cep cloned, Docker running)
  --force                  Overwrite an existing wrangler.jsonc
  --yes, -y                Don't ask; use flags/defaults
  --dry-run                Print every command instead of running it (nothing is created or written)
  --local                  Local development only: write wrangler.jsonc (placeholders) and .dev.vars; no Cloudflare calls
  --help, -h               This help
`

const VALUE_FLAGS = {
  '--name': 'name',
  '--domain': 'domain',
  '--workers-dev': 'workersDev',
  '--auth': 'auth',
  '--account-id': 'accountId',
  '--access-team': 'accessTeam',
  '--access-aud': 'accessAud',
  '--source-url': 'sourceUrl',
}
const BOOL_FLAGS = { '--deploy': 'deploy', '--yes': 'yes', '-y': 'yes', '--dry-run': 'dryRun', '--force': 'force', '--local': 'local', '--help': 'help', '-h': 'help' }

/** → { opts, errors } (errors: user-facing strings). */
export function parseArgs(argv) {
  const opts = { yes: false, dryRun: false, force: false, local: false, help: false }
  const errors = []
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i]
    let inline
    if (a.startsWith('--') && a.includes('=')) [a, inline] = [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]
    if (a in BOOL_FLAGS) { opts[BOOL_FLAGS[a]] = true; continue }
    if (a in VALUE_FLAGS) {
      const v = inline ?? argv[++i]
      if (v === undefined || (inline === undefined && v.startsWith('--'))) { errors.push(`${a} needs a value`); continue }
      opts[VALUE_FLAGS[a]] = v
      continue
    }
    errors.push(`unknown option: ${argv[i]}`)
  }
  if (opts.name !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(opts.name)) errors.push('--name: lowercase letters, digits and dashes (max 63)')
  if (opts.domain !== undefined) {
    opts.domain = opts.domain.replace(/^https?:\/\//, '').replace(/\/+$/, '').toLowerCase()
    if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(opts.domain)) errors.push('--domain: a hostname like latex.example.com')
  }
  if (opts.workersDev !== undefined && !/^[a-z0-9-]+$/.test(opts.workersDev)) errors.push('--workers-dev: your workers.dev subdomain, e.g. myname')
  if (opts.domain && opts.workersDev) errors.push('use either --domain or --workers-dev')
  if (opts.auth !== undefined && !['access', 'password'].includes(opts.auth)) errors.push('--auth: access or password')
  if (opts.accountId !== undefined && !/^[0-9a-f]{32}$/.test(opts.accountId)) errors.push('--account-id: 32 hex characters')
  if (opts.accessTeam !== undefined) {
    opts.accessTeam = normaliseTeam(opts.accessTeam)
    if (!opts.accessTeam) errors.push('--access-team: e.g. https://myteam.cloudflareaccess.com')
  }
  if (opts.accessAud !== undefined && !/^[0-9a-f]{32,128}$/.test(opts.accessAud)) errors.push('--access-aud: the hex "Application Audience (AUD) Tag"')
  if (opts.sourceUrl !== undefined && !/^https?:\/\/\S+$/.test(opts.sourceUrl)) errors.push('--source-url: an http(s) URL')
  return { opts, errors }
}

/** "myteam" | "myteam.cloudflareaccess.com" | "https://myteam.cloudflareaccess.com/" → "https://myteam.cloudflareaccess.com" ("" if invalid). */
export function normaliseTeam(v) {
  let s = String(v ?? '').trim().replace(/\/+$/, '')
  if (!s) return ''
  if (/^[a-z0-9-]+$/i.test(s)) s = `${s}.cloudflareaccess.com`
  if (!/^https?:\/\//.test(s)) s = `https://${s}`
  return /^https:\/\/[a-z0-9.-]+$/i.test(s) ? s.toLowerCase() : ''
}

// ---------------------------------------------------------------------------
// Config rendering

/**
 * Values that differ between deployments. Everything else in wrangler.jsonc comes verbatim from the template.
 * @typedef {{ name: string, accountId: string|null, domain: string|null, d1Name: string, d1Id: string, r2Bucket: string,
 *   appOrigin: string, accessTeam: string, accessAud: string, authMode: 'access'|'password', sourceUrl: string }} DeployValues
 */

/** Reads the deployment values back out of a parsed wrangler config (inverse of renderConfig). */
export function extractValues(cfg) {
  const d1 = (cfg.d1_databases ?? []).find(d => d.binding === 'DB') ?? {}
  const r2 = (cfg.r2_buckets ?? []).find(b => b.binding === 'BLOBS') ?? {}
  const route = (cfg.routes ?? []).find(r => r.custom_domain)
  return {
    name: cfg.name,
    accountId: cfg.account_id ?? null,
    domain: route ? route.pattern : null,
    d1Name: d1.database_name,
    d1Id: d1.database_id,
    r2Bucket: r2.bucket_name,
    appOrigin: cfg.vars?.APP_ORIGIN ?? '',
    accessTeam: cfg.vars?.ACCESS_TEAM_DOMAIN ?? '',
    accessAud: cfg.vars?.ACCESS_AUD ?? '',
    authMode: cfg.vars?.AUTH_MODE === 'password' ? 'password' : 'access',
    sourceUrl: cfg.vars?.SOURCE_URL ?? '',
    // Microsoft core fonts in the compile image (EULA: end-user download only — never in public images)
    msFonts: (cfg.containers?.[0]?.image_vars?.INCLUDE_MS_FONTS ?? '0') === '1',
  }
}

const q = s => JSON.stringify(String(s))

/** Replaces the value of `"key": <json>` — exactly `count` times (default 1) — or throws (template drift). */
function setKey(text, key, json, { indent, count = 1 } = {}) {
  const lead = indent === undefined ? '' : `^${' '.repeat(indent)}`
  const re = new RegExp(`(${lead}"${key}"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|true|false|\\d+)`, indent === undefined ? 'g' : 'gm')
  let n = 0
  const out = text.replace(re, (_, pre) => {
    n++
    return pre + json
  })
  if (n !== count) throw new Error(`wrangler.example.jsonc: expected ${count} "${key}" entr${count === 1 ? 'y' : 'ies'}, found ${n}`)
  return out
}

/**
 * Renders wrangler.jsonc from the template text (comments preserved).
 * @param {string} template contents of wrangler.example.jsonc
 * @param {DeployValues} v
 */
export function renderConfig(template, v) {
  let t = template
  t = setKey(t, 'name', q(v.name), { indent: 2 })
  if (v.accountId) t = setKey(t, 'account_id', q(v.accountId))
  else t = removeLine(t, /^\s*"account_id"\s*:.*\n/m, 'account_id')
  if (v.domain) {
    t = t.replace(/("routes"\s*:\s*\[\s*\{\s*"pattern"\s*:\s*)"[^"]*"/, (_, pre) => pre + q(v.domain))
    t = setKey(t, 'workers_dev', 'false')
  } else {
    t = removeLine(t, /^\s*"routes"\s*:.*\n/m, 'routes')
    t = setKey(t, 'workers_dev', v.workersDev === false ? 'false' : 'true')
  }
  t = setKey(t, 'database_name', q(v.d1Name))
  t = setKey(t, 'database_id', q(v.d1Id))
  t = setKey(t, 'bucket_name', q(v.r2Bucket))
  t = setKey(t, 'APP_ORIGIN', q(v.appOrigin))
  t = setKey(t, 'ACCESS_TEAM_DOMAIN', q(v.accessTeam ?? ''))
  t = setKey(t, 'ACCESS_AUD', q(v.accessAud ?? ''))
  t = setKey(t, 'AUTH_MODE', q(v.authMode))
  t = setKey(t, 'SOURCE_URL', q(v.sourceUrl))
  t = setKey(t, 'INCLUDE_MS_FONTS', q(v.msFonts ? '1' : '0'))
  // self-check: the result parses and carries exactly the requested values
  const back = extractValues(parseJsonc(t))
  for (const k of ['name', 'domain', 'd1Name', 'd1Id', 'r2Bucket', 'appOrigin', 'accessTeam', 'accessAud', 'authMode', 'sourceUrl', 'msFonts']) {
    const want = k === 'msFonts' ? !!v.msFonts : v[k] ?? (k === 'domain' ? null : '')
    if (back[k] !== want) throw new Error(`renderConfig: ${k} came out as ${JSON.stringify(back[k])}, wanted ${JSON.stringify(want)}`)
  }
  return t
}

function removeLine(text, re, what) {
  if (!re.test(text)) throw new Error(`wrangler.example.jsonc: no "${what}" line`)
  return text.replace(re, '')
}

/** Default deployment values for a name/domain/auth choice (before resources exist). */
export function defaultValues({ name = 'cloudleaf', domain = null, workersDev = null, auth = 'access', accountId = null, accessTeam = '', accessAud = '', sourceUrl } = {}) {
  const appOrigin = domain ? `https://${domain}` : workersDev ? `https://${name}.${workersDev}.workers.dev` : 'http://localhost:8787'
  return {
    name,
    accountId,
    domain: domain || null,
    d1Name: name,
    d1Id: PLACEHOLDER_D1,
    r2Bucket: name,
    appOrigin,
    accessTeam: accessTeam || '',
    accessAud: accessAud || '',
    authMode: auth === 'password' ? 'password' : 'access',
    sourceUrl: sourceUrl || 'https://github.com/agadin/cloudleaf',
    msFonts: false, // opt-in only (setup asks, showing https://corefonts.sourceforge.net/eula.htm)
  }
}

// ---------------------------------------------------------------------------
// Wrangler output parsing

export function parseWhoami(stdout) {
  const j = JSON.parse(stdout)
  if (!j || j.loggedIn === false) return null
  return { email: j.email ?? null, accounts: (j.accounts ?? []).map(a => ({ id: a.id, name: a.name })) }
}

/** `wrangler d1 list --json` → uuid of the database called `name`, or null. */
export function findD1(stdout, name) {
  const list = JSON.parse(stdout)
  const hit = (Array.isArray(list) ? list : []).find(d => d.name === name)
  return hit ? hit.uuid ?? hit.id ?? null : null
}

/** `wrangler r2 bucket list` (text: "name: <bucket>" lines) → whether `name` exists. */
export function hasR2Bucket(stdout, name) {
  return stdout.split('\n').some(l => {
    const m = /^\s*name:\s*(\S+)\s*$/.exec(l)
    return m && m[1] === name
  })
}

/** `wrangler secret list --format json` → secret names ([] if the Worker doesn't exist yet). */
export function parseSecretList(stdout) {
  try {
    const j = JSON.parse(stdout)
    return Array.isArray(j) ? j.map(s => s.name).filter(Boolean) : []
  } catch {
    return []
  }
}

export const randomSecret = () => randomBytes(32).toString('base64url')
