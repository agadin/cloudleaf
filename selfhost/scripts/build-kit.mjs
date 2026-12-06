#!/usr/bin/env node
// Builds the self-hosted server "kit": everything the runtime image needs to run Cloudleaf with plain
// workerd (no Node at request time, no wrangler, no Cloudflare account). Same method as the Mac app's
// server kit (desktop/scripts/build-server-kit.mjs): Miniflare assembles the workerd config once, here
// with the real in-container paths and a fixed-width placeholder per setting.
//
//   node selfhost/scripts/build-kit.mjs --repo <checkout> --out <kitDir> --data <dataDir> --assets <frontend/dist> [--port 8080]
//
// Output (<kitDir>, normally /opt/cloudleaf in the image):
//   kit.json             placeholders, directories to create, D1 file + migration list, socket names
//   workerd.capnp.tmpl   workerd config (binary capnp) with placeholders; paths point at <kitDir>/<dataDir>
//   assets/              copy of the frontend build (static files)
//   migrations/          worker/migrations (applied by start.mjs to an existing database)
//   seed/d1.sqlite       empty, fully migrated database (copied on first start)
//   bin/workerd          the workerd binary of this checkout (Linux: @cloudflare/workerd-linux-64|arm64)
//   start.mjs            the launcher (selfhost/scripts/start.mjs)
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { SELFHOST_SECRETS, SELFHOST_VARS, VAR_LEN, selfhostConfig, selfhostDevVars, varPlaceholder } from './gen-config.mjs'

const { values: a } = parseArgs({
  options: { repo: { type: 'string' }, out: { type: 'string' }, data: { type: 'string' }, assets: { type: 'string' }, port: { type: 'string', default: '8080' } },
})
if (!a.repo || !a.out || !a.data || !a.assets) {
  console.error('usage: build-kit.mjs --repo <checkout> --out <kitDir> --data <dataDir> --assets <frontend/dist> [--port 8080]')
  process.exit(2)
}
const repo = resolve(a.repo)
const out = resolve(a.out)
const DATA = resolve(a.data)
const port = Number(a.port)
const require = createRequire(join(repo, 'package.json'))
const wranglerBin = join(repo, 'node_modules/wrangler/bin/wrangler.js')
for (const need of [join(a.assets, 'manifest.json'), wranglerBin, join(repo, 'node_modules/miniflare/package.json')]) {
  if (!existsSync(need)) throw new Error(`missing ${need} (npm ci + frontend build first)`)
}

mkdirSync(out, { recursive: true })
for (const d of ['assets', 'migrations', 'seed', 'bin']) rmSync(join(out, d), { recursive: true, force: true })
mkdirSync(join(out, 'seed'), { recursive: true })
console.log('copying the frontend build → assets/')
cpSync(resolve(a.assets), join(out, 'assets'), { recursive: true })
cpSync(join(repo, 'worker/migrations'), join(out, 'migrations'), { recursive: true })
copyFileSync(join(repo, 'selfhost/scripts/start.mjs'), join(out, 'start.mjs'))

const work = mkdtempSync(join(tmpdir(), 'clself-'))
const serverDir = join(work, 'server')
const seedState = join(work, 'seed-state')
mkdirSync(serverDir, { recursive: true })
const { cfg, defaults } = selfhostConfig(repo, join(out, 'assets'))
const config = join(serverDir, 'wrangler.json')
writeFileSync(config, JSON.stringify(cfg, null, 2))
writeFileSync(join(serverDir, '.dev.vars'), selfhostDevVars(), { mode: 0o600 })
const env = { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' }

// 1. bundle (wrangler's own bundler, exactly like a deploy)
const bundleDir = join(serverDir, 'bundle')
execFileSync(process.execPath, [wranglerBin, 'deploy', '--dry-run', '--outdir', bundleDir, '-c', config], { cwd: serverDir, env, stdio: ['ignore', 'inherit', 'inherit'] })

// 2. D1 migrations → seed database (file name = Miniflare's id for the database; same under any persist dir)
execFileSync(process.execPath, [wranglerBin, 'd1', 'migrations', 'apply', cfg.d1_databases[0].database_name, '--local', '--persist-to', seedState, '-c', config], { cwd: serverDir, env, stdio: 'inherit' })
const d1Dir = join(seedState, 'v3/d1/miniflare-D1DatabaseObject')
const dbs = readdirSync(d1Dir).filter(f => f.endsWith('.sqlite') && f !== 'metadata.sqlite')
if (dbs.length !== 1) throw new Error(`expected one D1 database in ${d1Dir}, found ${dbs.join(', ')}`)
const seedDb = new DatabaseSync(join(d1Dir, dbs[0]))
const migrations = seedDb.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map(r => r.name)
seedDb.exec(`VACUUM INTO '${join(out, 'seed/d1.sqlite').replace(/'/g, "''")}'`)
seedDb.close()
const d1File = join('v3/d1/miniflare-D1DatabaseObject', dbs[0])

// 3. Miniflare assembles the workerd config; a tiny wrapper (MINIFLARE_WORKERD_PATH) saves it from stdin
//    (see desktop/local-server/prepare.mjs). The public port is a DIRECT socket to the Worker: requests never
//    pass Miniflare's dev entry worker, whose /cdn-cgi/local/* tools (data explorer, binding proxy,
//    scheduled trigger) must not be reachable from the network. Its own "entry" socket is moved to
//    127.0.0.1 inside the container at startup.
const cfgRead = require('wrangler').unstable_readConfig({ config })
const { workerOptions } = require('wrangler').unstable_getMiniflareWorkerOptions(config, undefined, { overrides: { enableContainers: false } })
delete workerOptions.modulesRules
delete workerOptions.rootPath
const { Miniflare, convertV4MiniflareOptions } = require('miniflare')
const workerd = require('workerd').default ?? require('workerd')
const captured = join(work, 'workerd.capnp')
const wrapper = join(work, 'capture-workerd.sh')
writeFileSync(wrapper, `#!/bin/sh\numask 077\ncat > "${captured}"\nexec "${workerd}" "$@" < "${captured}"\n`, { mode: 0o700 })
process.env.MINIFLARE_WORKERD_PATH = wrapper
const tmp = join(DATA, 'tmp')
mkdirSync(tmp, { recursive: true })
process.env.TMPDIR = tmp
const mf = new Miniflare(
  convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 0,
    resourcePersistencePath: join(DATA, 'v3'),
    resourceTmpPath: tmp,
    logRequests: false,
    workers: [{ name: cfgRead.name, ...workerOptions, modules: true, scriptPath: join(bundleDir, 'entry.js'), modulesRoot: bundleDir, unsafeDirectSockets: [{ host: '0.0.0.0', port }] }],
  })
)
await mf.ready
await mf.dispose()
const capnp = readFileSync(captured)
const text = capnp.toString('latin1')
const count = s => text.split(s).length - 1

// sanity: every placeholder present, no build-time path left that workerd would open
for (const v of [...SELFHOST_VARS, ...SELFHOST_SECRETS]) if (!text.includes(varPlaceholder(v))) throw new Error(`placeholder for ${v} missing from the workerd config`)
if (count(work) !== 0) throw new Error(`workerd config still references the build dir ${work}`)
if (count(repo) !== count('/..' + repo) + count('sourceURL=file://' + repo)) throw new Error(`workerd config references the checkout ${repo}`)
const directSockets = [...new Set(text.match(/direct:[0-9]+:[A-Za-z0-9_]+/g) ?? [])]
if (directSockets.length !== 1) throw new Error(`expected one direct socket, found ${directSockets.join(', ') || 'none'}`)
writeFileSync(join(out, 'workerd.capnp.tmpl'), capnp, { mode: 0o644 }) // placeholders only: no secrets inside

// 4. directories the config expects under the data dir (persistence + Miniflare scratch dirs)
const dirs = new Set()
const walk = d => {
  for (const e of readdirSync(d)) {
    const p = join(d, e)
    if (statSync(p).isDirectory()) {
      dirs.add(relative(DATA, p))
      walk(p)
    }
  }
}
if (existsSync(DATA)) walk(DATA)
for (const r of text.match(new RegExp(DATA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/[^\\u0000"\\s]*', 'g')) ?? []) {
  const rel = relative(DATA, r)
  if (rel && !rel.includes('.sqlite')) dirs.add(rel)
}

// 5. workerd binary of this checkout (the platform's own npm package)
mkdirSync(join(out, 'bin'), { recursive: true })
copyFileSync(workerd, join(out, 'bin/workerd'))
chmodSync(join(out, 'bin/workerd'), 0o755)
const workerdVersion = execFileSync(workerd, ['--version']).toString().trim()

const kit = {
  format: 1,
  builtAt: new Date().toISOString(),
  workerdVersion,
  varLen: VAR_LEN,
  data: DATA,
  port,
  directSocket: directSockets[0],
  placeholders: Object.fromEntries([...SELFHOST_VARS, ...SELFHOST_SECRETS].map(v => [v, varPlaceholder(v)])),
  secrets: SELFHOST_SECRETS,
  defaults: { AUTH_MODE: 'password', COMPILER_IDLE_MS: defaults.COMPILER_IDLE_MS, SOURCE_URL: defaults.SOURCE_URL, AI_MODEL_SMART: defaults.AI_MODEL_SMART, AI_MODEL_INLINE: defaults.AI_MODEL_INLINE },
  dirs: [...dirs].sort(),
  d1: { file: d1File, seed: 'seed/d1.sqlite', migrations },
}
writeFileSync(join(out, 'kit.json.new'), JSON.stringify(kit, null, 2))
renameSync(join(out, 'kit.json.new'), join(out, 'kit.json'))
rmSync(work, { recursive: true, force: true })
console.log(`self-host kit ready: ${out} (${migrations.length} migrations, workerd ${workerdVersion}, socket ${kit.directSocket})`)
