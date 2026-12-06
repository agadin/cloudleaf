#!/usr/bin/env node
// Seeds a sample project into the dev harness and exercises the real Worker routes:
//   node compiler/dev/drive-harness.mjs <projectDir> <projectId> <compiler>
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

const BASE = process.env.HARNESS_URL || 'http://localhost:8787'
const TEXT_EXT = /\.(tex|bib|cls|sty|bst|bbx|cbx|txt)$/i
const [dir, pid, compiler] = process.argv.slice(2)
const oid = () => crypto.randomBytes(12).toString('hex')

async function walk(root, rel = '', out = []) {
  for (const e of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) await walk(root, r, out)
    else out.push(r)
  }
  return out
}
const gitHash = buf => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex')

const rootId = oid()
const entities = [{ id: rootId, type: 'folder', name: 'rootFolder', parentId: null, path: '', created: new Date().toISOString() }]
const docs = {}
for (const f of await walk(dir)) {
  const buf = await fs.readFile(path.join(dir, f))
  const id = oid()
  if (TEXT_EXT.test(f)) {
    entities.push({ id, type: 'doc', name: path.basename(f), parentId: rootId, path: f, created: new Date().toISOString() })
    docs[id] = { lines: buf.toString('utf8').split('\n'), version: 1 }
  } else {
    const hash = gitHash(buf)
    const r = await fetch(`${BASE}/dev/blob/${hash}`, { method: 'PUT', body: buf })
    if (!r.ok) throw new Error(`blob upload ${r.status}`)
    entities.push({ id, type: 'file', name: path.basename(f), parentId: rootId, path: f, hash, size: buf.length, created: new Date().toISOString() })
  }
}
await fetch(`${BASE}/dev/seed/${pid}`, { method: 'POST', body: JSON.stringify({ name: path.basename(dir), compiler, entities, docs }) })

const time = async (label, fn) => {
  const t = performance.now()
  const r = await fn()
  console.log(`${label}: ${((performance.now() - t) / 1000).toFixed(2)}s`)
  return r
}
const compile = () =>
  fetch(`${BASE}/project/${pid}/compile?file_line_errors=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ check: 'silent', draft: false, incrementalCompilesEnabled: true, stopOnFirstError: false }),
  }).then(r => r.json())

const c1 = await time('compile #1 (cold start)', compile)
console.log(JSON.stringify({ status: c1.status, runs: c1.stats?.['latex-runs'], files: c1.outputFiles?.map(f => f.path), pdf: c1.outputFiles?.find(f => f.path === 'output.pdf')?.url }))
const pdf = c1.outputFiles.find(f => f.path === 'output.pdf')
const r = await fetch(BASE + pdf.url, { headers: { range: 'bytes=0-7' } })
console.log('pdf range:', r.status, r.headers.get('content-range'), JSON.stringify(await r.text()))
const log = await fetch(BASE + c1.outputFiles.find(f => f.path === 'output.log').url).then(r => r.text())
console.log('log missing files:', (log.match(/File `[^']+' not found/g) ?? []).length)
const c2 = await time('compile #2 (warm)', compile)
console.log(JSON.stringify({ status: c2.status, runs: c2.stats?.['latex-runs'] }))
console.log('sync/code:', await fetch(`${BASE}/project/${pid}/sync/code?file=main.tex&line=20&column=0&buildId=${c2.outputFiles[0].build}`).then(r => r.text()))
console.log('wordcount:', (await fetch(`${BASE}/project/${pid}/wordcount`).then(r => r.text())).slice(0, 120))
const dl = await fetch(`${BASE}/project/${pid}/output/output.pdf`, { method: 'GET' })
console.log('latest pdf:', dl.status, dl.headers.get('content-disposition'), dl.headers.get('content-length'))
await dl.body?.cancel()
console.log('status:', await fetch(`${BASE}/dev/status`).then(r => r.text()))
