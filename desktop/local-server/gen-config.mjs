#!/usr/bin/env node
// Generates the wrangler config for the desktop app's LOCAL Cloudleaf server from the repo's
// wrangler.jsonc, so bindings/DOs/containers never drift from production.
// Usage: node gen-config.mjs <repo> <outDir> <port> <compilePort>
// Changes vs production: entry = desktop/local-server/entry.ts; no account/routes/custom domain;
// no Workers AI binding (AI is proxied to the cloud by the app); absolute paths; dev = 127.0.0.1:<port>;
// no Cloudflare container: CompilerDO talks to the app's compile gateway (LOCAL_COMPILE_URL), which runs
// the same compile image in Docker, local TeX, or the cloud (see entry.ts / sync-engine/src/compile.rs).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve, isAbsolute } from 'node:path'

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

/** The committed bindings config: wrangler.jsonc, or the public template when a checkout has only that. */
export function repoWranglerConfig(repo) {
  for (const f of ['wrangler.jsonc', 'wrangler.example.jsonc']) {
    if (existsSync(resolve(repo, f))) return JSON.parse(stripJsonc(readFileSync(resolve(repo, f), 'utf8')))
  }
  throw new Error(`no wrangler.jsonc in ${repo}`)
}

/** D1 id of the LOCAL database (fixed, so the local data file never depends on anyone's cloud account). */
export const LOCAL_D1_ID = '00000000-0000-4000-8000-00000c10d1ea'

export function localConfig(repo, port, compilePort) {
  const cfg = repoWranglerConfig(repo)
  const abs = p => (isAbsolute(p) ? p : resolve(repo, p))
  delete cfg.$schema
  delete cfg.account_id
  delete cfg.routes
  delete cfg.ai
  cfg.workers_dev = false
  cfg.main = resolve(repo, 'desktop/local-server/entry.ts')
  if (cfg.assets?.directory) cfg.assets.directory = abs(cfg.assets.directory)
  for (const d of cfg.d1_databases ?? []) {
    if (d.migrations_dir) d.migrations_dir = abs(d.migrations_dir)
    d.database_id = LOCAL_D1_ID
  }
  for (const k of Object.keys(cfg.alias ?? {})) cfg.alias[k] = abs(cfg.alias[k])
  delete cfg.containers
  // nothing account-specific reaches the local server (Access is off: dev login as the owner email)
  const vars = { ...(cfg.vars ?? {}) }
  for (const k of ['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'AI_GATEWAY_ID']) if (k in vars) vars[k] = ''
  cfg.vars = {
    ...vars,
    // dev-login fallback (DEV_USER_EMAIL with an empty ACCESS_AUD) exists only in Access mode
    AUTH_MODE: 'access',
    APP_ORIGIN: `http://127.0.0.1:${port}`,
    ACCESS_AUD: '',
    LOCAL_PORT: String(port),
    LOCAL_COMPILE_URL: `http://127.0.0.1:${compilePort}`,
  }
  cfg.dev = { ...(cfg.dev ?? {}), ip: '127.0.0.1', port: Number(port), enable_containers: false }
  return cfg
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [repo, outDir, port, compilePort] = process.argv.slice(2)
  if (!repo || !outDir || !port || !compilePort) {
    console.error('usage: gen-config.mjs <repo> <outDir> <port> <compilePort>')
    process.exit(2)
  }
  mkdirSync(outDir, { recursive: true })
  writeFileSync(resolve(outDir, 'wrangler.json'), JSON.stringify(localConfig(repo, port, compilePort), null, 2))
  console.log(resolve(outDir, 'wrangler.json'))
}
