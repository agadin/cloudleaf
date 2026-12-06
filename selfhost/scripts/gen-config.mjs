// Wrangler config of the SELF-HOSTED server, generated from the public template wrangler.example.jsonc
// (never from a deployment's wrangler.jsonc: no account id, routes or Microsoft-fonts setting can leak
// into an image), so bindings, Durable Objects and migrations never drift from production.
// Changes vs production: entry = selfhost/entry.ts; no account/routes/custom domain; no Workers AI
// binding; no Cloudflare container (CompilerDO talks to the compose stack's compile service, see
// selfhost/entry.ts); absolute paths; every per-install value is a fixed-width placeholder that
// selfhost/scripts/start.mjs fills in from the container environment at startup.
import { readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { stripJsonc } from '../../desktop/local-server/gen-config.mjs'

/** Width of every placeholder (and so the maximum length of a value). */
export const VAR_LEN = 320
export const varPlaceholder = name => `@@CLSELF_${name}@@`.padEnd(VAR_LEN, '~')

/** D1 id of the self-hosted database (fixed, so the data file name never depends on anyone's account). */
export const SELFHOST_D1_ID = '00000000-0000-4000-8000-0000005e1f00'

/**
 * Every value start.mjs substitutes. `secret: true` ones go to .dev.vars (wrangler secrets), the rest to
 * vars. All are optional in the Worker (empty = unset); start.mjs validates the required ones.
 */
export const SELFHOST_VARS = [
  // production vars
  'APP_ORIGIN', 'AUTH_MODE', 'ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'AI_MODEL_SMART', 'AI_MODEL_INLINE',
  'COMPILER_IDLE_MS', 'SOURCE_URL', 'TEMPLATES_ADMIN_ID',
  'AI_DAILY_USER_MICROUSD', 'AI_DAILY_GLOBAL_MICROUSD', 'AI_DAILY_USER_REQUESTS', 'AI_DAILY_GLOBAL_REQUESTS',
  // pluggable AI providers (worker/src/ai): passed through as-is
  'AI_PROVIDER', 'AI_BASE_URL', 'AI_MODEL_COMPLETE', 'AI_MODEL_CHAT', 'AI_MODEL_COMMANDS', 'AI_ALLOW_CUSTOM_ENDPOINTS',
  // self-hosting (selfhost/lib.ts)
  'COMPILE_URL', 'INTERNAL_ORIGIN', 'TRUST_PROXY', 'INSECURE_HTTP_COOKIES',
]
export const SELFHOST_SECRETS = ['SIGNING_KEY', 'GITHUB_TOKEN_KEY', 'BACKUP_KEY_WRAP', 'SETUP_TOKEN', 'COMPILE_TOKEN', 'AI_API_KEY', 'AI_KEY_SECRET']

/**
 * @param repo checkout root
 * @param assetsDir absolute path of the frontend build the server will serve
 */
export function selfhostConfig(repo, assetsDir) {
  const cfg = JSON.parse(stripJsonc(readFileSync(resolve(repo, 'wrangler.example.jsonc'), 'utf8')))
  const abs = p => (isAbsolute(p) ? p : resolve(repo, p))
  const defaults = { ...(cfg.vars ?? {}) }
  for (const k of ['$schema', 'account_id', 'routes', 'ai', 'containers', 'observability']) delete cfg[k]
  cfg.workers_dev = false
  cfg.main = resolve(repo, 'selfhost/entry.ts')
  cfg.assets = { ...cfg.assets, directory: assetsDir }
  for (const d of cfg.d1_databases ?? []) {
    if (d.migrations_dir) d.migrations_dir = abs(d.migrations_dir)
    d.database_id = SELFHOST_D1_ID
  }
  for (const k of Object.keys(cfg.alias ?? {})) cfg.alias[k] = abs(cfg.alias[k])
  // DEV_USER_EMAIL / AI_GATEWAY_ID are fixed empty (and removed again by selfhost/lib.ts cleanEnv)
  cfg.vars = { DEV_USER_EMAIL: '', AI_GATEWAY_ID: '', ...Object.fromEntries(SELFHOST_VARS.map(v => [v, varPlaceholder(v)])) }
  cfg.dev = { ...(cfg.dev ?? {}), enable_containers: false }
  return { cfg, defaults }
}

/** .dev.vars with a placeholder per secret. */
export function selfhostDevVars() {
  return SELFHOST_SECRETS.map(v => `${v}=${varPlaceholder(v)}`).join('\n') + '\n'
}
