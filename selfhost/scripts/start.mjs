#!/usr/bin/env node
// Launcher of the self-hosted Cloudleaf server (the runtime image's entrypoint; Node >= 22.13 for node:sqlite).
//  1. reads the settings from the environment (docs/SELF_HOSTING.md, selfhost/.env.example) and checks them;
//  2. generates SIGNING_KEY / GITHUB_TOKEN_KEY / BACKUP_KEY_WRAP / AI_KEY_SECRET once if not given (kept in <data>/secrets.json, 0600);
//  3. creates the data directories, copies the seed database on first start, applies new D1 migrations
//     (idempotent, recorded in d1_migrations exactly like `wrangler d1 migrations apply`);
//  4. fills the kit's workerd config template (fixed-width placeholders) and runs workerd on it, feeding
//     the config on stdin (the secrets never touch the disk in a config file).
// Env: CLOUDLEAF_KIT (default: this script's directory), and the settings below.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const log = (...a) => console.log('[cloudleaf]', ...a)

export class ConfigError extends Error {}

const TOKEN_RE = /^[A-Za-z0-9_-]+$/
const isOn = v => ['1', 'true', 'yes', 'on'].includes(String(v ?? '').trim().toLowerCase())

/**
 * Settings from the environment → the Worker's vars/secrets. Pure (tested in selfhost/test/start.test.mjs).
 * @param {Record<string,string|undefined>} e process.env
 * @param {{defaults: Record<string,string>}} kit
 * @param {Record<string,string>} stored generated secrets (secrets.json)
 * @returns {{ vars: Record<string,string>, warnings: string[] }}
 */
export function resolveSettings(e, kit, stored = {}) {
  const warnings = []
  const get = k => (e[k] ?? '').trim()
  const raw = get('PUBLIC_URL')
  if (!raw) throw new ConfigError('PUBLIC_URL is required (the address people open, e.g. https://latex.example.com)')
  let u
  try {
    u = new URL(raw)
  } catch {
    throw new ConfigError(`PUBLIC_URL is not a URL: ${raw}`)
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ConfigError('PUBLIC_URL must start with https:// (or http://)')
  if (u.pathname !== '/' || u.search || u.hash || u.username) throw new ConfigError('PUBLIC_URL must be an origin without a path (Cloudleaf cannot run under a sub-path)')
  const authMode = (get('AUTH_MODE') || kit.defaults.AUTH_MODE || 'password').toLowerCase()
  if (authMode !== 'password' && authMode !== 'access') throw new ConfigError('AUTH_MODE must be "password" or "access"')
  const compileToken = get('COMPILE_TOKEN')
  if (compileToken.length < 32 || !TOKEN_RE.test(compileToken)) {
    throw new ConfigError('COMPILE_TOKEN must be at least 32 characters of A-Z a-z 0-9 _ - (e.g. `openssl rand -hex 32`), the same value for both containers')
  }
  const setupToken = get('SETUP_TOKEN')
  if (authMode === 'password' && setupToken.length < 16) {
    warnings.push('SETUP_TOKEN is not set (or shorter than 16 characters): /setup-admin cannot create the first administrator until it is.')
  }
  if (authMode === 'access' && (!get('ACCESS_TEAM_DOMAIN') || !get('ACCESS_AUD'))) {
    warnings.push('AUTH_MODE=access without ACCESS_TEAM_DOMAIN and ACCESS_AUD: every request will be refused.')
  }
  const insecure = isOn(get('INSECURE_HTTP_COOKIES'))
  if (u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) && !insecure) {
    warnings.push('PUBLIC_URL is plain http: browsers drop the login cookie (Secure). Put HTTPS in front, or set INSECURE_HTTP_COOKIES=1 on a trusted LAN.')
  }
  const vars = {
    APP_ORIGIN: u.origin,
    AUTH_MODE: authMode,
    ACCESS_TEAM_DOMAIN: get('ACCESS_TEAM_DOMAIN'),
    ACCESS_AUD: get('ACCESS_AUD'),
    AI_MODEL_SMART: get('AI_MODEL_SMART') || kit.defaults.AI_MODEL_SMART || '',
    AI_MODEL_INLINE: get('AI_MODEL_INLINE') || kit.defaults.AI_MODEL_INLINE || '',
    COMPILER_IDLE_MS: get('COMPILER_IDLE_MS') || kit.defaults.COMPILER_IDLE_MS || '300000',
    SOURCE_URL: get('SOURCE_URL') || kit.defaults.SOURCE_URL || '',
    TEMPLATES_ADMIN_ID: get('TEMPLATES_ADMIN_ID'),
    AI_DAILY_USER_MICROUSD: get('AI_DAILY_USER_MICROUSD'),
    AI_DAILY_GLOBAL_MICROUSD: get('AI_DAILY_GLOBAL_MICROUSD'),
    AI_DAILY_USER_REQUESTS: get('AI_DAILY_USER_REQUESTS'),
    AI_DAILY_GLOBAL_REQUESTS: get('AI_DAILY_GLOBAL_REQUESTS'),
    AI_PROVIDER: (get('AI_PROVIDER') || 'none').toLowerCase(),
    AI_BASE_URL: get('AI_BASE_URL'),
    AI_MODEL_COMPLETE: get('AI_MODEL_COMPLETE'),
    AI_MODEL_CHAT: get('AI_MODEL_CHAT'),
    AI_MODEL_COMMANDS: get('AI_MODEL_COMMANDS'),
    AI_ALLOW_CUSTOM_ENDPOINTS: get('AI_ALLOW_CUSTOM_ENDPOINTS'),
    COMPILE_URL: (get('COMPILE_URL') || 'http://compiler:8080').replace(/\/+$/, ''),
    INTERNAL_ORIGIN: (get('INTERNAL_ORIGIN') || 'http://cloudleaf:8080').replace(/\/+$/, ''),
    TRUST_PROXY: isOn(get('TRUST_PROXY')) ? '1' : '',
    INSECURE_HTTP_COOKIES: insecure ? '1' : '',
    // secrets
    SIGNING_KEY: get('SIGNING_KEY') || stored.SIGNING_KEY || '',
    GITHUB_TOKEN_KEY: get('GITHUB_TOKEN_KEY') || stored.GITHUB_TOKEN_KEY || '',
    BACKUP_KEY_WRAP: get('BACKUP_KEY_WRAP') || stored.BACKUP_KEY_WRAP || '',
    SETUP_TOKEN: setupToken,
    COMPILE_TOKEN: compileToken,
    AI_API_KEY: get('AI_API_KEY'),
    AI_KEY_SECRET: get('AI_KEY_SECRET') || stored.AI_KEY_SECRET || '',
  }
  for (const k of ['COMPILE_URL', 'INTERNAL_ORIGIN']) {
    if (!/^https?:\/\/[^/]+$/.test(vars[k])) throw new ConfigError(`${k} must be an origin like http://host:port`)
  }
  for (const [k, v] of Object.entries(vars)) {
    if (/[\u0000-\u001f\u007f]/.test(v)) throw new ConfigError(`${k} contains control characters`)
  }
  return { vars, warnings }
}

/**
 * The long-lived keys: from the environment, else generated once and kept in <data>/secrets.json.
 * @returns {Record<string, string>}
 */
export function loadStoredSecrets(file, e) {
  let stored = {}
  if (existsSync(file)) stored = JSON.parse(readFileSync(file, 'utf8'))
  let changed = false
  for (const k of ['SIGNING_KEY', 'GITHUB_TOKEN_KEY', 'BACKUP_KEY_WRAP', 'AI_KEY_SECRET']) {
    if ((e[k] ?? '').trim() || stored[k]) continue
    stored[k] = randomBytes(32).toString('hex')
    changed = true
  }
  if (changed) writeFileSync(file, JSON.stringify(stored, null, 2) + '\n', { mode: 0o600 })
  return stored
}

/** Replaces every occurrence of `from` with `to` (same length) in place; returns the count. */
export function replaceAllSameLength(buf, from, to) {
  if (from.length !== to.length) throw new Error('length mismatch')
  let count = 0
  let i = buf.indexOf(from)
  while (i !== -1) {
    to.copy(buf, i)
    count++
    i = buf.indexOf(from, i + from.length)
  }
  return count
}

/** The kit's config template with every placeholder replaced by `value` padded with spaces (the Worker trims). */
export function fillTemplate(template, kit, vars) {
  const buf = Buffer.from(template)
  for (const [name, ph] of Object.entries(kit.placeholders)) {
    const v = vars[name] ?? ''
    const bytes = Buffer.from(v, 'utf8')
    if (bytes.length > kit.varLen) throw new ConfigError(`${name} is longer than ${kit.varLen} bytes`)
    const padded = Buffer.concat([bytes, Buffer.alloc(kit.varLen - bytes.length, 0x20)])
    if (replaceAllSameLength(buf, Buffer.from(ph, 'latin1'), padded) === 0) throw new Error(`kit template has no placeholder for ${name}`)
  }
  return buf
}

/** First start: copy the migrated seed database. Later (image updates): apply new migrations. Idempotent. */
export async function migrate(kitDir, kit, dataDir) {
  const db = join(dataDir, kit.d1.file)
  if (!existsSync(db)) {
    mkdirSync(dirname(db), { recursive: true })
    copyFileSync(join(kitDir, kit.d1.seed), db)
    log(`created the database (${kit.d1.migrations.length} migrations)`)
  }
  const { DatabaseSync } = await import('node:sqlite')
  const sqlite = new DatabaseSync(db)
  try {
    sqlite.exec('CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)')
    const applied = new Set(sqlite.prepare('SELECT name FROM d1_migrations').all().map(r => r.name))
    const files = readdirSync(join(kitDir, 'migrations')).filter(f => f.endsWith('.sql')).sort()
    let n = 0
    for (const name of files) {
      if (applied.has(name)) continue
      const sql = readFileSync(join(kitDir, 'migrations', name), 'utf8')
      sqlite.exec('BEGIN')
      try {
        sqlite.exec(sql)
        sqlite.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name)
        sqlite.exec('COMMIT')
      } catch (err) {
        sqlite.exec('ROLLBACK')
        throw new Error(`database migration ${name} failed: ${err.message}`)
      }
      log(`applied migration ${name}`)
      n++
    }
    return n
  } finally {
    sqlite.close()
  }
}

/** Whether the password-mode administrator exists (then a missing SETUP_TOKEN is expected). */
async function hasAdministrator(kit, dataDir) {
  const { DatabaseSync } = await import('node:sqlite')
  const sqlite = new DatabaseSync(join(dataDir, kit.d1.file), { readOnly: true })
  try {
    return !!sqlite.prepare('SELECT 1 FROM auth_credentials WHERE is_admin = 1 LIMIT 1').get()
  } catch {
    return false
  } finally {
    sqlite.close()
  }
}

async function main() {
  const kitDir = process.env.CLOUDLEAF_KIT || dirname(fileURLToPath(import.meta.url))
  const kit = JSON.parse(readFileSync(join(kitDir, 'kit.json'), 'utf8'))
  const dataDir = kit.data
  if (!existsSync(dataDir)) throw new ConfigError(`data directory ${dataDir} does not exist (mount a volume there)`)
  for (const d of kit.dirs) mkdirSync(join(dataDir, d), { recursive: true })
  const stored = loadStoredSecrets(join(dataDir, 'secrets.json'), process.env)
  const { vars, warnings } = resolveSettings(process.env, kit, stored)
  await migrate(kitDir, kit, dataDir)
  const admin = await hasAdministrator(kit, dataDir)
  for (const w of warnings) if (!(admin && w.startsWith('SETUP_TOKEN'))) log('WARNING:', w)
  const config = fillTemplate(readFileSync(join(kitDir, 'workerd.capnp.tmpl')), kit, vars)
  log(`starting on :${kit.port} for ${vars.APP_ORIGIN} (auth: ${vars.AUTH_MODE}, compile service: ${vars.COMPILE_URL}, AI: ${vars.AI_PROVIDER})`)
  const child = spawn(
    join(kitDir, 'bin/workerd'),
    [
      'serve', '--binary', '--experimental',
      // Miniflare's dev entry socket stays inside the container; the public port is the direct socket
      '--socket-addr=entry=127.0.0.1:0',
      // Miniflare's Node-side loopback service does not exist here (the Worker never needs it)
      '--external-addr=loopback=127.0.0.1:9',
      '-',
    ],
    { cwd: dataDir, stdio: ['pipe', 'inherit', 'inherit'] }
  )
  child.stdin.end(config)
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig))
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 0 : 1)))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(err => {
    console.error('[cloudleaf] cannot start:', err instanceof ConfigError ? err.message : err)
    process.exit(err instanceof ConfigError ? 64 : 1)
  })
}
