#!/usr/bin/env node
// Trademark hygiene for the vendored Overleaf locales: "Overleaf" used as the product name in a
// translation becomes `__appName__` (i18next default variable = ExposedSettings.appName, "Cloudleaf"),
// so the UI never presents Cloudleaf as Overleaf. Idempotent; re-run after every upstream locale sync.
//
//   node scripts/brand-locales.mjs [--check]     (--check: exit 1 if a file would change)
//
// Not replaced: domains/URLs/identifiers (overleaf.com, @overleaf/...), keys, and the values in
// KEEP, where "Overleaf" is a literal name the user must find elsewhere (a Zotero collection).
// Only the value side of each `"key": "value"` line is touched, so diffs stay minimal.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIR = path.join(ROOT, 'frontend/web/locales')
const KEEP = new Set(['zotero_sync_multiple_collections', 'zotero_sync_no_collection'])
const CHECK = process.argv.includes('--check')

// product name: "Overleaf" (any inflection suffix stays: "Overleafa", "Overleaf-Konto", "Overleaf’s"),
// not preceded by a Latin letter/digit/./@ (CJK text has no spaces) or followed by a domain/path; plus the CE+ gallery title in lower case.
const PRODUCT = /(?<![A-Za-z0-9_./@])Overleaf(?![\w-]*\.(?:com|org|io)\b)(?!\/)/gu
const LOWER_TITLE = /(?<![\p{L}\d_./@-])overleaf(?: ce\+)?(?= )(?![^"]*\.com)/gu

let changed = 0
let replaced = 0
for (const f of fs.readdirSync(DIR).filter(n => n.endsWith('.json')).sort()) {
  const p = path.join(DIR, f)
  const src = fs.readFileSync(p, 'utf8')
  const out = src
    .split('\n')
    .map(line => {
      const m = line.match(/^(\s*"((?:[^"\\]|\\.)*)":\s*")(.*)("\s*,?\s*)$/)
      if (!m || KEEP.has(m[2])) return line
      const [, head, , value, tail] = m
      let v = value.replace(PRODUCT, () => (replaced++, '__appName__'))
      if (m[2] === 'overleaf_template_gallery') v = v.replace(LOWER_TITLE, () => (replaced++, '__appName__'))
      return head + v + tail
    })
    .join('\n')
  JSON.parse(out) // still valid
  if (out !== src) {
    changed++
    if (!CHECK) fs.writeFileSync(p, out)
  }
}
console.error(`${CHECK ? 'would change' : 'changed'} ${changed} locale files, ${replaced} product-name uses → __appName__`)
process.exit(CHECK && changed ? 1 : 0)
