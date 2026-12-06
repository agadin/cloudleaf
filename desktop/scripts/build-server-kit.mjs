#!/usr/bin/env node
// Builds the desktop app's self-contained "server kit": everything the packaged Cloudleaf.app needs to run
// the local Cloudleaf server WITHOUT a source checkout, Node or npm on the user's Mac.
//
//   node desktop/scripts/build-server-kit.mjs <repo> <outDir>
//
// Output (<outDir>):
//   kit.json             placeholders, directories to create, D1 seed + migration list
//   workerd.capnp.tmpl   workerd config assembled by Miniflare (binary capnp) with placeholders
//   assets/              copy of frontend/dist (static files)
//   migrations/          worker/migrations (applied by the app to an existing local database)
//   seed/d1.sqlite       empty, fully migrated local database (copied on first start)
//   bin/workerd          the workerd binary of this checkout (release.sh moves it to Contents/MacOS)
//
// How: the same steps the app runs in checkout mode (gen-config.mjs → .dev.vars → D1 migrations →
// prepare.mjs) are run ONCE here, with every per-install value replaced by a fixed-width placeholder:
//   * paths (the app's data dir, the kit dir inside the .app) are placeholder directories of PATH_LEN
//     characters; the app substitutes the real path left-padded with '/' (`///Users/x/...` is the same path);
//   * vars/secrets (owner email, keys, ports, per-launch compile + session tokens) are placeholders of VAR_LEN
//     characters; the app substitutes value + trailing spaces and desktop/local-server/entry.ts trims them.
// Substitution keeps every capnp text length unchanged, so the binary config stays valid.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, copyFileSync, chmodSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { localConfig } from '../local-server/gen-config.mjs'

const [repoArg, outArg] = process.argv.slice(2)
if (!repoArg || !outArg) {
  console.error('usage: build-server-kit.mjs <repo> <outDir>')
  process.exit(2)
}
const repo = resolve(repoArg)
const out = resolve(outArg)
const require = createRequire(join(repo, 'package.json'))

export const PATH_LEN = 400
export const VAR_LEN = 320
const VARS = ['SIGNING_KEY', 'GITHUB_TOKEN_KEY', 'BACKUP_KEY_WRAP', 'DEV_USER_EMAIL', 'CLOUD_AI_PROXY', 'AI_PROXY_SECRET', 'LOCAL_COMPILE_TOKEN', 'LOCAL_SESSION_TOKEN', 'APP_ORIGIN', 'LOCAL_PORT', 'LOCAL_COMPILE_URL']
const varPlaceholder = name => `@@CLKIT_${name}@@`.padEnd(VAR_LEN, '~')

for (const need of ['frontend/dist/manifest.json', 'node_modules/wrangler/bin/wrangler.js', 'node_modules/miniflare/package.json']) {
  if (!existsSync(join(repo, need))) throw new Error(`missing ${need} (npm ci + frontend/scripts/locked-build.sh first)`)
}

// placeholder directories of exactly PATH_LEN characters (realpath'd tmp so nothing resolves them further)
const base = execFileSync('/bin/realpath', [mkdtempSync(join(tmpdir(), 'clkit-'))]).toString().trim()
const placeholderDir = tag => {
  // path components are limited to 255 bytes: pad with several `PPP…` components
  let p = join(base, tag)
  if (p.length > PATH_LEN - 8) throw new Error('tmp path too long')
  while (p.length < PATH_LEN) p += '/' + 'P'.repeat(Math.min(200, PATH_LEN - p.length - 1) || 1)
  return p.slice(0, PATH_LEN)
}
const DATA = placeholderDir('DATA')
const KIT = placeholderDir('KIT')
const serverDir = join(DATA, 'server')
const stateDir = join(DATA, 'state')
mkdirSync(serverDir, { recursive: true })
mkdirSync(stateDir, { recursive: true })
mkdirSync(KIT, { recursive: true })

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
console.log('copying frontend/dist → assets/')
cpSync(join(repo, 'frontend/dist'), join(out, 'assets'), { recursive: true })
// Miniflare indexes the assets at the KIT placeholder path (symlink → the real copy)
symlinkSync(join(out, 'assets'), join(KIT, 'assets'))

// 1. wrangler config (same generator as the app's checkout mode), vars → placeholders
const cfg = localConfig(repo, 8797, 8796)
cfg.assets.directory = join(KIT, 'assets')
for (const v of ['APP_ORIGIN', 'LOCAL_PORT', 'LOCAL_COMPILE_URL']) cfg.vars[v] = varPlaceholder(v)
writeFileSync(join(serverDir, 'wrangler.json'), JSON.stringify(cfg, null, 2))
// 2. secrets / per-install values
const devVars = ['SIGNING_KEY', 'GITHUB_TOKEN_KEY', 'BACKUP_KEY_WRAP', 'DEV_USER_EMAIL', 'CLOUD_AI_PROXY', 'AI_PROXY_SECRET', 'LOCAL_COMPILE_TOKEN', 'LOCAL_SESSION_TOKEN']
writeFileSync(join(serverDir, '.dev.vars'), devVars.map(v => `${v}=${varPlaceholder(v)}`).join('\n') + '\nACCESS_AUD=\n', { mode: 0o600 })

const node = process.execPath
const env = { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false', MINIFLARE_WORKERD_V8_FLAGS: '--optimize-for-size --max-semi-space-size=1 --max-old-space-size=192' }
// 3. D1 migrations → seed database
execFileSync(node, [join(repo, 'node_modules/wrangler/bin/wrangler.js'), 'd1', 'migrations', 'apply', 'cloudleaf', '--local', '--persist-to', stateDir, '-c', join(serverDir, 'wrangler.json')], { cwd: serverDir, env, stdio: 'inherit' })
const d1Dir = join(stateDir, 'v3/d1/miniflare-D1DatabaseObject')
const dbs = readdirSync(d1Dir).filter(f => f.endsWith('.sqlite') && f !== 'metadata.sqlite')
if (dbs.length !== 1) throw new Error(`expected one D1 database in ${d1Dir}, found ${dbs.join(', ')}`)
const d1File = relative(DATA, join(d1Dir, dbs[0]))
const migrations = execFileSync('/usr/bin/sqlite3', [join(d1Dir, dbs[0]), 'SELECT name FROM d1_migrations ORDER BY id']).toString().trim().split('\n').filter(Boolean)
mkdirSync(join(out, 'seed'), { recursive: true })
execFileSync('/usr/bin/sqlite3', [join(d1Dir, dbs[0]), `VACUUM INTO '${join(out, 'seed/d1.sqlite')}'`])
cpSync(join(repo, 'worker/migrations'), join(out, 'migrations'), { recursive: true })

// 4. bundle + workerd config (prepare.mjs, the app's own preparation step)
execFileSync(node, [join(repo, 'desktop/local-server/prepare.mjs'), repo, serverDir, stateDir], { cwd: serverDir, env, stdio: 'inherit' })
const capnp = readFileSync(join(serverDir, 'workerd.capnp'))
const text = capnp.toString('latin1')
// sanity: no path of this machine except the placeholders may remain in the config
const count = s => text.split(s).length - 1
// the checkout path may appear only inside JS comments (esbuild `// ../repo/…` module markers, Miniflare's
// `//# sourceURL=file:///repo/…`) — never as a path workerd would open
if (count(repo) !== count('/..' + repo) + count('sourceURL=file://' + repo)) throw new Error(`workerd config still references the checkout (${repo})`)
if (count(base) !== count(DATA) + count(KIT)) throw new Error('workerd config references a build-time path outside the placeholders')
for (const v of VARS) if (!text.includes(varPlaceholder(v))) throw new Error(`placeholder for ${v} missing from the workerd config`)
writeFileSync(join(out, 'workerd.capnp.tmpl'), capnp, { mode: 0o600 })

// 5. directories the config expects under the data dir (persistence + Miniflare scratch dirs)
const dirs = []
const walk = d => {
  for (const e of readdirSync(d)) {
    const p = join(d, e)
    if (statSync(p).isDirectory()) {
      dirs.push(relative(DATA, p))
      walk(p)
    }
  }
}
walk(DATA)
const referenced = new Set(text.match(new RegExp(DATA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^\\u0000"\\s]*', 'g')) ?? [])
for (const r of referenced) {
  const rel = relative(DATA, r)
  if (rel && !rel.includes('.sqlite') && !dirs.includes(rel)) dirs.push(rel)
}

// 6. workerd binary of this checkout
const workerd = require('workerd').default ?? require('workerd')
mkdirSync(join(out, 'bin'), { recursive: true })
copyFileSync(workerd, join(out, 'bin/workerd'))
chmodSync(join(out, 'bin/workerd'), 0o755)
const workerdVersion = execFileSync(workerd, ['--version']).toString().trim()

const kit = {
  format: 1,
  builtAt: new Date().toISOString(),
  workerdVersion,
  pathLen: PATH_LEN,
  varLen: VAR_LEN,
  placeholders: { data: DATA, kit: KIT, vars: Object.fromEntries(VARS.map(v => [v, varPlaceholder(v)])) },
  dirs: dirs.filter(d => !d.startsWith('server/bundle') && d !== 'server').sort(),
  d1: { file: d1File, seed: 'seed/d1.sqlite', migrations },
}
writeFileSync(join(out, 'kit.json'), JSON.stringify(kit, null, 2))
rmSync(base, { recursive: true, force: true })
console.log(`server kit ready: ${out} (${migrations.length} migrations, workerd ${workerdVersion})`)
