#!/usr/bin/env node
// Cloudleaf self-host setup. Run from anywhere inside the repo:  node scripts/setup.mjs [--dry-run] [--help]
// Creates or reuses the D1 database + R2 bucket, writes wrangler.jsonc from wrangler.example.jsonc, generates
// secrets and stores them with `wrangler secret put` (stdin; never printed or written to disk), applies the D1
// migrations and prints the remaining steps. Guide: docs/SETUP.md. Logic: scripts/lib/setup-flow.mjs.
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs, USAGE } from './lib/setup-lib.mjs'
import { runSetup, SetupError } from './lib/setup-flow.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const wranglerBin = resolve(repo, 'node_modules/wrangler/bin/wrangler.js')

const { opts, errors } = parseArgs(process.argv.slice(2))
if (opts.help) {
  process.stdout.write(USAGE)
  process.exit(0)
}
if (errors.length) {
  for (const e of errors) console.error(`error: ${e}`)
  console.error('\n' + USAGE)
  process.exit(2)
}
if (!opts.dryRun && !opts.local && !existsSync(wranglerBin)) {
  console.error('wrangler is not installed: run `npm install` in the repository root first.')
  process.exit(1)
}

let accountEnv = opts.accountId
const shellQuote = a => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)

/** Runs `wrangler <args>` (cwd = repo). Secrets go in on stdin only. Dry run: prints the command, runs nothing. */
function wrangler(args, o = {}) {
  const printed = `$ npx wrangler ${args.map(shellQuote).join(' ')}${o.secret ? '   # value: generated, piped on stdin, not shown' : ''}`
  console.log(printed)
  if (opts.dryRun) return Promise.resolve({ code: 0, stdout: '' })
  return new Promise((resolveRun, reject) => {
    const env = { ...process.env }
    if (accountEnv) env.CLOUDFLARE_ACCOUNT_ID = accountEnv
    const child = spawn(process.execPath, [wranglerBin, ...args], { cwd: repo, env, stdio: ['pipe', o.capture ? 'pipe' : 'inherit', 'inherit'] })
    let stdout = ''
    if (o.capture) child.stdout.on('data', d => (stdout += d))
    child.on('error', reject)
    child.on('close', code => resolveRun({ code: code ?? 1, stdout }))
    child.stdin.end(o.input ?? '')
  })
}

let rl = null
async function ask(question, def) {
  rl ??= createInterface({ input: process.stdin, output: process.stdout })
  const a = await rl.question(`${question}${def ? ` [${def}]` : ''}: `)
  return a.trim() || def || ''
}

try {
  const result = await runSetup(opts, {
    wrangler,
    ask,
    log: (l = '') => console.log(l),
    readFile: p => readFileSync(resolve(repo, p), 'utf8'),
    writeFile: (p, s, mode) => {
      writeFileSync(resolve(repo, p), s, mode ? { mode } : undefined)
      if (mode) chmodSync(resolve(repo, p), mode)
    },
    exists: p => existsSync(resolve(repo, p)),
    onAccount: id => (accountEnv = id), // later commands run with CLOUDFLARE_ACCOUNT_ID=<chosen account>
  })
  void result
} catch (e) {
  if (e instanceof SetupError) {
    console.error(`\nSetup stopped: ${e.message}`)
    process.exitCode = 1
  } else throw e
} finally {
  rl?.close()
}
