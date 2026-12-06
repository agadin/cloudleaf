#!/usr/bin/env node
// One-shot preparation of the desktop app's local server (run by the app before every start; exits).
//   node prepare.mjs <repo> <serverDir>
// Expects <serverDir>/wrangler.json (gen-config.mjs) and <serverDir>/.dev.vars (written by the app).
//  1. bundles the Worker with wrangler's own bundler (`wrangler deploy --dry-run --outdir`) — only when
//     a source file is newer than the last bundle;
//  2. resolves the Miniflare options exactly as `wrangler dev` would (bindings, DOs, D1, R2, assets,
//     vars + .dev.vars), lets Miniflare assemble its workerd config once, captures that config and
//     exits. Output: <serverDir>/workerd.capnp (binary, 0600 — contains the secrets).
// The app then runs `workerd serve --binary` on that config directly: no Node, wrangler, esbuild or
// file watcher stays resident. Persistence = `wrangler dev --persist-to <persistDir>` layout
// (<persistDir>/v3/{d1,r2,do}), so `wrangler d1 migrations apply --persist-to` works on it.
//   node prepare.mjs <repo> <serverDir> <persistDir>
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync, writeFileSync, existsSync, chmodSync, mkdirSync, renameSync, rmSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [repo, serverDir, persistDir] = process.argv.slice(2)
if (!repo || !serverDir || !persistDir) {
  console.error('usage: prepare.mjs <repo> <serverDir> <persistDir>')
  process.exit(2)
}
const require = createRequire(resolve(repo, 'package.json'))
const config = join(serverDir, 'wrangler.json')
const bundleDir = join(serverDir, 'bundle')
const bundle = join(bundleDir, 'entry.js')

function newest(p) {
  let st
  try {
    st = statSync(p)
  } catch {
    return 0
  }
  if (!st.isDirectory()) return st.mtimeMs
  let m = st.mtimeMs
  for (const e of readdirSync(p)) if (e !== 'node_modules' && !e.startsWith('.')) m = Math.max(m, newest(join(p, e)))
  return m
}

const sources = [
  join(repo, 'worker/src'),
  join(repo, 'desktop/local-server/entry.ts'),
  join(repo, 'package-lock.json'),
  config,
]
const srcTime = Math.max(...sources.map(newest))
const bundleTime = existsSync(bundle) ? statSync(bundle).mtimeMs : 0
if (srcTime > bundleTime) {
  const t = Date.now()
  execFileSync(process.execPath, [resolve(repo, 'node_modules/wrangler/bin/wrangler.js'), 'deploy', '--dry-run', '--outdir', bundleDir, '-c', config], {
    cwd: serverDir,
    env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  console.log(`bundled the Worker in ${Date.now() - t} ms`)
} else {
  console.log('bundle is up to date')
}

const cfg = require('wrangler').unstable_readConfig({ config })
const { workerOptions } = require('wrangler').unstable_getMiniflareWorkerOptions(config, undefined, { overrides: { enableContainers: false } })
// options miniflare 5's v4 converter can't take; the prebuilt bundle needs neither
delete workerOptions.modulesRules
delete workerOptions.rootPath
// Miniflare assembles the workerd config; a tiny wrapper (MINIFLARE_WORKERD_PATH) saves it from stdin.
const { Miniflare, convertV4MiniflareOptions } = require('miniflare')
const workerd = require('workerd').default ?? require('workerd')
const out = join(serverDir, 'workerd.capnp')
const partial = out + '.new'
rmSync(partial, { force: true })
const wrapper = join(serverDir, 'capture-workerd.sh')
// Miniflare writes the whole config and closes stdin; read it to a file first, then exec workerd so
// the pid Miniflare kills on dispose IS workerd (a `tee | workerd` pipeline left workerd orphaned).
writeFileSync(wrapper, `#!/bin/sh\numask 077\ncat > "${partial}"\nexec "${workerd}" "$@" < "${partial}"\n`, { mode: 0o700 })
process.env.MINIFLARE_WORKERD_PATH = wrapper
// Miniflare's scratch dirs (e.g. the email binding's store) go under TMPDIR and are deleted on
// dispose; keep them inside the app's data dir and recreate the ones the config references.
const tmp = join(serverDir, 'tmp')
rmSync(tmp, { recursive: true, force: true })
mkdirSync(tmp, { recursive: true })
process.env.TMPDIR = tmp
const mf = new Miniflare(
  convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 0,
    resourcePersistencePath: join(persistDir, 'v3'),
    resourceTmpPath: tmp,
    logRequests: false,
    workers: [{ name: cfg.name, ...workerOptions, modules: true, scriptPath: bundle, modulesRoot: bundleDir }],
  })
)
await mf.ready
await mf.dispose()
chmodSync(partial, 0o600)
const cfgText = readFileSync(partial).toString('latin1')
for (const m of new Set(cfgText.match(new RegExp(tmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^\\u0000"\\s]*', 'g')) ?? [])) {
  mkdirSync(m, { recursive: true })
}
renameSync(partial, out)
writeFileSync(join(serverDir, 'workerd.json'), JSON.stringify({ bin: workerd }))
console.log('wrote', out)
