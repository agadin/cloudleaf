// Post-build sanity check for frontend/dist (Workers static assets limits +
// files the HTML shells rely on). Usage: node scripts/check-dist.mjs
import fs from 'node:fs'
import path from 'node:path'

const DIST = path.resolve(import.meta.dirname, '../dist')
const MAX_FILE = 25 * 1024 * 1024 // Workers static asset per-file limit
const MAX_FILES = 20000 // Workers static assets per-version file limit (paid plan)

let count = 0
let total = 0
const tooBig = []
;(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p)
    else {
      const { size } = fs.statSync(p)
      count++
      total += size
      if (size > MAX_FILE) tooBig.push(`${path.relative(DIST, p)} (${size} bytes)`)
    }
  }
})(DIST)

const manifest = JSON.parse(fs.readFileSync(path.join(DIST, 'manifest.json'), 'utf8'))
const missing = []
for (const [name, ep] of Object.entries(manifest.entrypoints)) {
  for (const f of [...(ep.assets.js ?? []), ...(ep.assets.css ?? [])]) {
    if (!fs.existsSync(path.join(DIST, f))) missing.push(`${name}: ${f}`)
  }
}
for (const f of ['socket.io/socket.io.js', 'favicon.svg', 'web.sitemanifest.json']) {
  if (!fs.existsSync(path.join(DIST, f))) missing.push(f)
}

console.log(`dist: ${count} files, ${(total / 1024 / 1024).toFixed(1)} MiB`)
let ok = true
if (tooBig.length) { ok = false; console.error('files over 25 MiB:\n  ' + tooBig.join('\n  ')) }
if (count > MAX_FILES) { ok = false; console.error(`too many files (${count} > ${MAX_FILES})`) }
if (missing.length) { ok = false; console.error('missing:\n  ' + missing.join('\n  ')) }
process.exit(ok ? 0 : 1)
