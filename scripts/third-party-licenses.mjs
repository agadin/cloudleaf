#!/usr/bin/env node
// Regenerates THIRD_PARTY_LICENSES.md from the dependencies that actually ship.
//
//   node scripts/third-party-licenses.mjs [--compiler-image <docker image>] [--check]
//
// Sources (no network, no extra tools):
//   * Worker (Cloudflare + the desktop app's local server): the closure of the root package.json
//     `dependencies` in ./node_modules (devDependencies are build/test tools and do not ship).
//   * Frontend bundle (frontend/dist): every bare import in the frontend sources that webpack
//     bundles (frontend/web/frontend, frontend/web/modules/*/frontend, frontend/cloudleaf-modules),
//     resolved in frontend/node_modules, plus the closure of their `dependencies`; plus libraries
//     copied verbatim into dist/js/libs and the web fonts in dist/fonts.
//   * macOS app: `cargo metadata` of desktop/ (normal dependencies of the workspace members for
//     aarch64-apple-darwin; build/dev dependencies do not ship).
//   * Compile container: with --compiler-image, the node_modules of clsi and the Debian packages
//     inside the built image (docker run); without it, that section is carried over unchanged.
//   * TeX Live, Microsoft core fonts: fixed text (see docs/LICENSING.md).
// --check exits 1 if the file would change (CI).
//
// Every licence is classified; anything not on the allow-list below is listed under "Needs review"
// at the top of the file, and the script exits 2 when there is one (after writing the file).
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = path.join(ROOT, 'THIRD_PARTY_LICENSES.md')
const args = process.argv.slice(2)
const opt = name => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const CHECK = args.includes('--check')
const IMAGE = opt('--compiler-image')

// ------------------------------------------------------------------ licence classification
// OK = compatible with distributing Cloudleaf under AGPL-3.0 and inside the signed macOS app.
const PERMISSIVE = new Set([
  'MIT', 'MIT-0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'BSD-3-Clause-Clear', '0BSD', 'Apache-2.0',
  'Zlib', 'Unlicense', 'CC0-1.0', 'BlueOak-1.0.0', 'Python-2.0', 'Unicode-3.0', 'Unicode-DFS-2016',
  'BSL-1.0', 'WTFPL', 'CC-BY-3.0', 'CC-BY-4.0', 'OFL-1.1', 'Artistic-2.0', 'X11', 'bzip2-1.0.6',
  'NCSA', 'PSF-2.0', 'Ruby', 'AFL-2.1', 'curl', 'CDLA-Permissive-2.0',
])
const COPYLEFT_OK = new Set([
  'AGPL-3.0', 'AGPL-3.0-only', 'AGPL-3.0-or-later', 'GPL-3.0', 'GPL-3.0-only', 'GPL-3.0-or-later',
  'GPL-2.0-or-later', 'LGPL-2.1', 'LGPL-2.1-only', 'LGPL-2.1-or-later', 'LGPL-3.0', 'LGPL-3.0-only',
  'LGPL-3.0-or-later', 'MPL-2.0', 'LGPL-2.0-or-later', 'EPL-2.0 OR GPL-2.0-or-later',
])
// Known-bad for this project: GPL-2.0-only cannot be combined with (A)GPL-3.0 code; the rest are
// non-free or carry field-of-use restrictions.
const BAD = /GPL-2\.0(-only)?$|^GPL-2\.0$|SSPL|BUSL|Commons-Clause|CC-BY-NC|CC-BY-ND|JSON|UNLICENSED|proprietary|Elastic/i

function normalise(lic) {
  if (!lic) return 'UNKNOWN'
  if (typeof lic === 'object') lic = Array.isArray(lic) ? lic.map(l => l.type ?? l).join(' OR ') : (lic.type ?? 'UNKNOWN')
  lic = String(lic).trim().replace(/\s+/g, ' ').replace(/^\((.*)\)$/, '$1')
  // licence exceptions only add permissions (e.g. Apache-2.0 WITH LLVM-exception)
  lic = lic.replace(/ WITH [\w.-]+/g, '')
  const fixes = { 'Apache 2.0': 'Apache-2.0', 'Apache License 2.0': 'Apache-2.0', 'BSD': 'BSD-3-Clause', 'MIT/X11': 'MIT', 'MIT License': 'MIT', 'Public Domain': 'Unlicense', 'GPL-2.0+': 'GPL-2.0-or-later', 'LGPL-2.1+': 'LGPL-2.1-or-later' }
  return fixes[lic] ?? lic.replace(/\//g, ' OR ')
}

/** ok | copyleft | review */
function classify(lic) {
  const l = normalise(lic)
  if (PERMISSIVE.has(l)) return 'ok'
  if (COPYLEFT_OK.has(l)) return 'copyleft'
  // SPDX expressions: OR = we may choose any acceptable branch; AND = every part must be acceptable
  if (/ OR /.test(l)) {
    const parts = l.split(/ OR /).map(p => classify(p.replace(/[()]/g, '').trim()))
    if (parts.includes('ok')) return 'ok'
    if (parts.includes('copyleft')) return 'copyleft'
    return 'review'
  }
  if (/ AND /.test(l)) {
    const parts = l.split(/ AND /).map(p => classify(p.replace(/[()]/g, '').trim()))
    if (parts.includes('review')) return 'review'
    return parts.includes('copyleft') ? 'copyleft' : 'ok'
  }
  if (BAD.test(l)) return 'review'
  return 'review'
}

// ------------------------------------------------------------------ npm helpers
function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

/** Node resolution of `name` starting at directory `from`, stopping at `stop`. */
function resolvePkg(name, from, stop) {
  let dir = from
  for (;;) {
    const p = path.join(dir, 'node_modules', name, 'package.json')
    if (fs.existsSync(p)) return path.dirname(p)
    if (dir === stop || dir === path.dirname(dir)) return null
    dir = path.dirname(dir)
  }
}

function licenceOf(dir, pj) {
  let lic = pj.license ?? pj.licenses
  if (!lic || /^SEE LICEN[CS]E/i.test(String(lic))) {
    const f = fs.readdirSync(dir).find(n => /^(LICEN[CS]E|COPYING)/i.test(n))
    const text = f ? fs.readFileSync(path.join(dir, f), 'utf8').slice(0, 600) : ''
    if (/MIT License|Permission is hereby granted, free of charge/i.test(text)) lic = 'MIT'
    else if (/Apache License[\s\S]*Version 2\.0/i.test(text)) lic = 'Apache-2.0'
    else if (/ISC License|Permission to use, copy, modify, and\/or distribute/i.test(text)) lic = 'ISC'
    else if (lic) lic = `${lic} (${f ?? 'no file'})`
  }
  return normalise(lic)
}

/** Closure of `roots` (package names, resolved from `base`) over dependencies + optionalDependencies. */
function npmClosure(roots, base, stop = base) {
  const seen = new Map() // dir -> entry
  const queue = roots.map(n => [n, base])
  const missing = new Set()
  const workspace = new Set()
  while (queue.length) {
    const [name, from] = queue.shift()
    const link = resolvePkg(name, from, stop)
    if (!link) {
      // not installed here = an optional platform-specific build for another OS/CPU (see os/cpu skip below)
      continue
    }
    const dir = fs.realpathSync(link)
    if (seen.has(dir)) continue
    const pj = readJson(path.join(dir, 'package.json')) ?? {}
    // platform-specific native builds (package.json `os`/`cpu`) differ per machine: skip them so the
    // output is the same on macOS and Linux CI (they share the licence of their parent package)
    if (pj.os || pj.cpu) {
      seen.set(dir, null)
      continue
    }
    if (!dir.split(path.sep).includes('node_modules')) {
      // a workspace package = Overleaf's own code in frontend/libraries (AGPL-3.0 via the repository
      // LICENSE, whatever its package.json says): not third-party, but follow its dependencies
      workspace.add(pj.name ?? name)
      seen.set(dir, null)
      for (const d of Object.keys({ ...pj.dependencies, ...pj.optionalDependencies })) queue.push([d, dir])
      continue
    }
    seen.set(dir, {
      name: pj.name ?? name,
      version: pj.version ?? '?',
      license: licenceOf(dir, pj),
      repo: repoUrl(pj),
    })
    for (const d of Object.keys({ ...pj.dependencies, ...pj.optionalDependencies })) queue.push([d, dir])
  }
  return { pkgs: dedupe([...seen.values()].filter(Boolean)), missing: [...missing].sort(), workspace: [...workspace].sort() }
}

function repoUrl(pj) {
  let r = typeof pj.repository === 'string' ? pj.repository : pj.repository?.url
  if (!r) return pj.homepage ?? ''
  r = r.replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git:\/\//, 'https://').replace(/^github:/, 'https://github.com/')
  if (/^[\w.-]+\/[\w.-]+$/.test(r)) r = `https://github.com/${r}`
  return r
}

function dedupe(list) {
  const m = new Map()
  for (const p of list) {
    const k = `${p.name}@${p.version}`
    if (!m.has(k)) m.set(k, p)
  }
  return [...m.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
}

// ------------------------------------------------------------------ frontend import scan
function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (/^(test|tests|stories|__tests__|cypress)$/.test(e.name)) continue
      walk(p, out)
    } else if (/\.(m?[jt]sx?|cjs)$/.test(e.name) && !/\.(test|spec|stories)\.[jt]sx?$/.test(e.name)) out.push(p)
  }
  return out
}

function frontendImports() {
  const FE = path.join(ROOT, 'frontend')
  const dirs = [path.join(FE, 'web/frontend'), path.join(FE, 'cloudleaf-modules')]
  const modules = path.join(FE, 'web/modules')
  if (fs.existsSync(modules)) for (const m of fs.readdirSync(modules)) dirs.push(path.join(modules, m, 'frontend'))
  const names = new Set()
  const re = /(?:import\s[^'"]*?from\s*|import\s*\(\s*|require\s*\(\s*|import\s+|export\s[^'"]*?from\s*)['"]([^'"./][^'"]*)['"]/g
  for (const d of dirs)
    for (const f of walk(d)) {
      const src = fs.readFileSync(f, 'utf8')
      for (const m of src.matchAll(re)) {
        const spec = m[1]
        if (spec.startsWith('@/') || spec.startsWith('@cloudleaf-modules') || spec.startsWith('@modules') || spec.startsWith('@wf') || spec.startsWith('@ol-types') || spec.startsWith('node:')) continue
        const parts = spec.split('/')
        const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
        if (/^[@a-z0-9][\w./@-]*$/i.test(name)) names.add(name)
      }
    }
  return [...names].sort()
}

// ------------------------------------------------------------------ cargo
function cargoPackages() {
  const desktop = path.join(ROOT, 'desktop')
  let meta
  try {
    meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--locked', '--filter-platform', 'aarch64-apple-darwin'], { cwd: desktop, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }))
  } catch (e) {
    return null
  }
  const byId = new Map(meta.packages.map(p => [p.id, p]))
  const nodes = new Map(meta.resolve.nodes.map(n => [n.id, n]))
  const members = new Set(meta.workspace_members)
  const seen = new Set()
  const queue = [...members]
  while (queue.length) {
    const id = queue.shift()
    if (seen.has(id)) continue
    seen.add(id)
    for (const d of nodes.get(id)?.deps ?? []) {
      // ship only "normal" dependencies (kind null); build scripts and dev-deps run on the build machine
      if (d.dep_kinds.some(k => k.kind === null)) queue.push(d.pkg)
    }
  }
  return dedupe(
    [...seen].filter(id => !members.has(id)).map(id => {
      const p = byId.get(id)
      return { name: p.name, version: p.version, license: normalise(p.license ?? (p.license_file ? `see ${p.license_file}` : null)), repo: p.repository ?? '' }
    })
  )
}

// ------------------------------------------------------------------ compile image
function imageSection(image) {
  const script = `
set -e
cd /overleaf
node -e '
const fs = require("fs"), path = require("path")
function walk(dir) {
  if (!fs.existsSync(dir)) return
  for (const e of fs.readdirSync(dir)) {
    if (e.startsWith(".")) continue
    if (e.startsWith("@")) { walk(path.join(dir, e)); continue }
    const pj = path.join(dir, e, "package.json")
    // workspace links = the Overleaf libraries (AGPL-3.0), not third-party
    if (!fs.existsSync(pj) || fs.lstatSync(path.join(dir, e)).isSymbolicLink()) continue
    try {
      const p = JSON.parse(fs.readFileSync(pj, "utf8"))
      if (p.name && p.version) console.log(JSON.stringify({ name: p.name, version: p.version, license: p.license ?? p.licenses ?? null }))
    } catch {}
    walk(path.join(dir, e, "node_modules"))
  }
}
walk("node_modules"); for (const d of ["libraries", "services"]) for (const e of fs.readdirSync(d)) walk(path.join(d, e, "node_modules"))
'
echo '---DEB---'
dpkg-query -W -f='\${Package}\\t\${Version}\\n'
echo '---DEBCOPY---'
for d in /usr/share/doc/*/; do [ -f "$d/copyright" ] && basename "$d"; done
echo '---TL---'
ls /usr/local/texlive/2025/ | tr '\\n' ' '
`
  const out = execFileSync('docker', ['run', '--rm', '--platform', 'linux/amd64', '--entrypoint', 'bash', image, '-c', script], { encoding: 'utf8', maxBuffer: 1 << 28 })
  const [npmPart, rest] = out.split('---DEB---')
  const [debPart, rest2] = rest.split('---DEBCOPY---')
  const [copyPart, tlPart] = rest2.split('---TL---')
  const npm = dedupe(
    npmPart.trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(p => !p.name.startsWith('@overleaf/')).map(p => ({ ...p, license: normalise(p.license), repo: '' }))
  )
  const withCopyright = new Set(copyPart.trim().split('\n'))
  const debs = debPart.trim().split('\n').map(l => l.split('\t'))
  return { npm, debs, withCopyright, tl: tlPart.trim() }
}

// ------------------------------------------------------------------ rendering
const review = []
function table(title, pkgs, where) {
  const counts = {}
  const lines = [`| Package | Version | Licence |`, `|---|---|---|`]
  for (const p of pkgs) {
    const c = classify(p.license)
    counts[p.license] = (counts[p.license] ?? 0) + 1
    if (c === 'review') review.push({ ...p, where })
    const name = p.repo && /^https?:/.test(p.repo) ? `[${p.name}](${p.repo})` : p.name
    lines.push(`| ${name} | ${p.version} | ${p.license}${c === 'review' ? ' ⚠' : ''} |`)
  }
  const summary = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(', ')
  return `### ${title}\n\n${pkgs.length} packages — ${summary}\n\n<details><summary>Full list</summary>\n\n${lines.join('\n')}\n\n</details>\n`
}

function fontSection() {
  const dir = path.join(ROOT, 'frontend/web/frontend/fonts')
  const dist = fs.existsSync(path.join(ROOT, 'frontend/dist/fonts')) ? fs.readdirSync(path.join(ROOT, 'frontend/dist/fonts')) : []
  const rows = ['| Font | Licence | In frontend/dist |', '|---|---|---|']
  for (const f of fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()) {
    const files = fs.readdirSync(path.join(dir, f))
    const licFile = files.find(n => /^(OFL|LICEN[CS]E)/i.test(n))
    const text = licFile ? fs.readFileSync(path.join(dir, f, licFile), 'utf8') : ''
    const lic = /SIL OPEN FONT LICENSE|Open Font License/i.test(text) ? 'OFL-1.1' : /Apache License/i.test(text) ? 'Apache-2.0' : licFile ? `see ${licFile}` : 'UNKNOWN'
    const woffs = files.filter(n => n.endsWith('.woff2')).map(n => n.replace(/\.(ttf\.)?woff2$/, ''))
    const shipped = woffs.some(w => dist.some(d => d.startsWith(w)))
    if (classify(lic) === 'review') review.push({ name: `font ${f}`, version: '', license: lic, where: 'frontend fonts' })
    rows.push(`| ${f} | ${lic} (\`frontend/web/frontend/fonts/${f}/${licFile ?? '?'}\`) | ${shipped ? 'yes' : 'no'} |`)
  }
  return rows.join('\n')
}

function copiedLibs(feBase) {
  const libs = path.join(ROOT, 'frontend/dist/js/libs')
  if (!fs.existsSync(libs)) return []
  return fs.readdirSync(libs).map(d => {
    const name = d.replace(/-\d[\w.]*$/, '')
    const pdir = resolvePkg(name, feBase, feBase)
    const pj = pdir && readJson(path.join(pdir, 'package.json'))
    return pj ? { name: pj.name, version: pj.version, license: licenceOf(pdir, pj), repo: repoUrl(pj) } : { name, version: '?', license: 'UNKNOWN', repo: '' }
  })
}

// ------------------------------------------------------------------ main
const worker = npmClosure(Object.keys(readJson(path.join(ROOT, 'package.json')).dependencies ?? {}), ROOT)
const feBase = path.join(ROOT, 'frontend')
const imports = frontendImports().filter(n => resolvePkg(n, path.join(feBase, 'web'), feBase))
const fe = npmClosure(imports, path.join(feBase, 'web'), feBase)
const feList = dedupe([...fe.pkgs.filter(p => !p.name.startsWith('@overleaf/')), ...copiedLibs(feBase)])
const cargo = cargoPackages()

let imageMd
if (IMAGE) {
  const img = imageSection(IMAGE)
  const debRows = ['| Package | Version | copyright file kept |', '|---|---|---|', ...img.debs.map(([n, v]) => `| ${n} | ${v} | ${img.withCopyright.has(n) ? 'yes' : '**no**'} |`)]
  const missingCopyright = img.debs.filter(([n]) => !img.withCopyright.has(n)).length
  imageMd = `<!-- compiler-image:begin (generated from ${IMAGE}) -->
${table('clsi production dependencies (node_modules in the image, excluding the linked Overleaf workspace libraries, AGPL-3.0 Overleaf code)', img.npm, 'compile image npm')}
### Debian packages in the image

${img.debs.length} packages from Debian bookworm (and the official \`node\` image). Their licences (GPL-2+, LGPL, BSD, MIT, Artistic, AGPL-3.0 for Ghostscript, OFL-1.1 for fonts-liberation2, AGPL-3.0 with font exception for fonts-urw-base35, ...) are in each package's \`/usr/share/doc/<package>/copyright\` inside the image${missingCopyright ? ` — **${missingCopyright} packages have no copyright file in the image**` : ''}. Sources: https://sources.debian.org/ (\`apt-get source <package>=<version>\`).

<details><summary>Package list</summary>

${debRows.join('\n')}

</details>
<!-- compiler-image:end -->`
} else {
  const prev = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : ''
  const m = prev.match(/<!-- compiler-image:begin[\s\S]*?<!-- compiler-image:end -->/)
  imageMd = m ? m[0] : '<!-- compiler-image:begin -->\n_Not generated: run with `--compiler-image <tag>` against a locally built compile image._\n<!-- compiler-image:end -->'
  // keep the flagged entries of the carried-over section visible
  for (const row of (m?.[0] ?? '').matchAll(/^\| (.+?) \| (.+?) \| (.+?) ⚠ \|$/gm)) review.push({ name: row[1], version: row[2], license: row[3], where: 'compile image npm' })
}

const sections = [
  `## 1. Worker (Cloudflare Worker; also the macOS app's local server)\n\nProduction \`dependencies\` of \`package.json\` and their dependencies, from \`node_modules\`. The Worker also bundles Overleaf's own libraries from \`frontend/libraries\` (\`overleaf-editor-core\`, \`@overleaf/o-error\`: AGPL-3.0, part of Overleaf).${worker.missing.length ? ` Not installed (optional/platform-specific): ${worker.missing.join(', ')}.` : ''}\n\n${table('npm', worker.pkgs, 'worker')}`,
  `## 2. Web frontend (\`frontend/dist\`)\n\nThe Overleaf frontend (AGPL-3.0, Overleaf / Overleaf Extended CE contributors; changes in \`frontend/PATCHES.md\`) bundles the packages below: every package imported by the bundled sources, their runtime dependencies, and the libraries copied into \`dist/js/libs\`. Overleaf's own workspace libraries (${fe.workspace.join(', ')}) are Overleaf code under the repository's AGPL-3.0 and not listed (\`overleaf-editor-core\`'s package.json says "Proprietary", but it is published in the AGPL-3.0 overleaf/overleaf repository). Notable: CodeMirror 6 (MIT), PDF.js (\`pdfjs-dist\`, Apache-2.0), MathJax (Apache-2.0), React (MIT), Bootstrap (MIT), KaTeX (MIT). Each minified chunk also keeps the original licence comments in \`*.js.LICENSE.txt\` next to it.${fe.missing.length ? `\n\nOptional dependencies not installed on this platform (not bundled): ${fe.missing.join(', ')}.` : ''}\n\n${table('npm', feList, 'frontend')}\n### Web fonts\n\n${fontSection()}\n`,
  cargo
    ? `## 3. macOS app (\`desktop/\`, Rust)\n\nNormal (shipped) dependencies of the workspace crates for \`aarch64-apple-darwin\`, from \`cargo metadata\`. The app itself is AGPL-3.0-only. It runs \`workerd\` (Apache-2.0, Cloudflare) as the local server.\n\n${table('crates', cargo, 'macOS app')}`
    : `## 3. macOS app (\`desktop/\`, Rust)\n\n_cargo not available when this file was generated._\n`,
  `## 4. Compile container (\`compiler/Dockerfile\`)\n\n* **Overleaf clsi** (\`upstream/overleaf-cep/services/clsi\`, AGPL-3.0, patched: \`compiler/PATCHES.md\`) and its npm dependencies (below).\n* **TeX Live 2025** — a collection of thousands of independently licensed packages, all free software under the TeX Live guidelines (LPPL, GPL, LGPL, OFL, BSD, public domain, ...): https://tug.org/texlive/copying.html. The image is built from the \`texlive/texlive:TL2025-historic\` image (Island of TeX); the per-package licences are recorded in \`/usr/local/texlive/2025/tlpkg/texlive.tlpdb\` (\`catalogue-license\` lines) and \`LICENSE.TL\` / \`LICENSE.CTAN\`. Sources of every binary and package: the TL2025 historic archive (https://ftp.math.utah.edu/pub/tex/historic/systems/texlive/2025/).\n* **Fonts**: Liberation 2.1.5 (SIL OFL 1.1, \`fonts-liberation2\`), URW base35 (AGPL-3.0 with font exception, \`fonts-urw-base35\`), plus the fonts inside TeX Live.\n* **Microsoft core fonts: NOT included.** Their EULA does not allow redistributing them as part of another product; a deployment can fetch them at build time (\`INCLUDE_MS_FONTS=1\`, the builder accepts the EULA). See docs/LICENSING.md.\n\n${imageMd}\n`,
  `## 5. macOS app: TeX Live and fonts (downloaded on the user's Mac, not shipped)\n\nThe app does not contain TeX Live. On request it downloads the same TeX Live 2025 packages from the TL2025 historic archive (same licences as above), Liberation 2.1.5 (OFL-1.1, from github.com/liberationfonts) and URW base35 (AGPL-3.0 with font exception, from github.com/ArtifexSoftware). The Microsoft core fonts are downloaded only after the user accepted Microsoft's EULA in the app (\`install_ms_fonts(accepted = true)\`).\n`,
]

const reviewMd = review.length
  ? `## Needs review\n\nLicences the generator could not classify as compatible (check each by hand; known outcomes are recorded in docs/LICENSING.md):\n\n| Package | Version | Licence | Where |\n|---|---|---|---|\n${dedupe(review).map(p => `| ${p.name} | ${p.version} | ${p.license} | ${p.where} |`).join('\n')}\n`
  : `## Needs review\n\nNothing: every licence found is on the allow-list.\n`

const md = `# Third-party licences

Generated by \`node scripts/third-party-licenses.mjs\` — do not edit by hand. Cloudleaf itself is
AGPL-3.0 (see \`LICENSE\` and \`NOTICE\`). This lists the third-party components each shipped artefact
contains and their licences; the full licence texts are in each package (\`node_modules/<pkg>/LICENSE\`,
\`~/.cargo/registry/src/*/<crate>/LICENSE*\`, the \`*.LICENSE.txt\` files next to the frontend bundles,
\`/usr/share/doc/*/copyright\` in the compile image).

Licence allow-list (compatible with AGPL-3.0 distribution and with shipping inside the signed macOS
app): permissive (MIT, ISC, BSD, Apache-2.0, Zlib, 0BSD, CC0, Unicode, OFL-1.1, ...) and copyleft
licences compatible with AGPL-3.0 (GPL-3.0, LGPL, MPL-2.0, GPL-2.0-or-later). Everything else is
flagged below. ⚠ marks a flagged row in the tables.

${reviewMd}
${sections.join('\n')}`

if (CHECK) {
  const prev = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : ''
  if (prev !== md) {
    console.error('THIRD_PARTY_LICENSES.md is out of date: run node scripts/third-party-licenses.mjs')
    process.exit(1)
  }
} else {
  fs.writeFileSync(OUT, md)
}
console.error(`worker ${worker.pkgs.length}, frontend ${feList.length}, crates ${cargo?.length ?? 'n/a'}; needs review: ${dedupe(review).length}`)
for (const p of dedupe(review)) console.error(`  review: ${p.name}@${p.version} ${p.license} (${p.where})`)
process.exit(review.length && !CHECK ? 2 : 0)
