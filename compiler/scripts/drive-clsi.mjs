#!/usr/bin/env node
// Drive a locally running compile container (docker run ... -p 8080:8080) through clsi's HTTP API.
// Text sources are sent inline; binaries as URLs served by a tiny static server on this host
// (reachable from the container as http://host.docker.internal:<port>).
//
//   node compiler/scripts/drive-clsi.mjs compile <projectDir> <projectId> <compiler> [--timeout s] [--sync full|incremental] [--label x]
//   node compiler/scripts/drive-clsi.mjs aux-save <projectId> <file.tar>
//   node compiler/scripts/drive-clsi.mjs aux-restore <projectId> <file.tar>
//   node compiler/scripts/drive-clsi.mjs stats
//   node compiler/scripts/drive-clsi.mjs sync-code <projectId> <file> <line>
//   node compiler/scripts/drive-clsi.mjs wordcount <projectId> <file>
import http from 'node:http'
import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'

const BASE = process.env.CLSI_URL || 'http://127.0.0.1:8080'
const STATIC_PORT = Number(process.env.STATIC_PORT || 8765)
const STATIC_HOST = process.env.STATIC_HOST || 'host.docker.internal'
const TEXT_EXT = /\.(tex|bib|cls|sty|bst|bbx|cbx|lbx|def|cfg|txt|clo|ltx|dtx|ist|md)$/i

async function walk(root, rel = '', out = []) {
  for (const e of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) await walk(root, r, out)
    else if (e.isFile()) out.push(r)
  }
  return out
}

function startStatic(root) {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname.replace(/^\/files\//, ''))
    const abs = path.resolve(root, rel)
    if (!abs.startsWith(path.resolve(root) + path.sep)) return res.writeHead(403).end()
    const s = createReadStream(abs)
    s.on('error', () => res.writeHead(404).end())
    s.on('open', () => res.writeHead(200, { 'content-type': 'application/octet-stream' }))
    s.pipe(res)
  })
  return new Promise(resolve => server.listen(STATIC_PORT, '0.0.0.0', () => resolve(server)))
}

const stats = async () => (await fetch(`${BASE}/cloudleaf/stats`)).json()

async function compile(dir, projectId, compiler, opts) {
  const files = await walk(dir)
  const resources = []
  for (const f of files) {
    if (TEXT_EXT.test(f)) resources.push({ path: f, content: await fs.readFile(path.join(dir, f), 'utf8') })
    else {
      const st = await fs.stat(path.join(dir, f))
      resources.push({
        path: f,
        url: `http://${STATIC_HOST}:${STATIC_PORT}/files/${f.split('/').map(encodeURIComponent).join('/')}`,
        modified: Math.floor(st.mtimeMs),
      })
    }
  }
  const server = await startStatic(dir)
  const body = {
    compile: {
      options: {
        compiler,
        timeout: opts.timeout,
        draft: false,
        stopOnFirstError: false,
        check: 'silent',
        flags: ['-file-line-error'],
        syncType: opts.sync,
        syncState: 'drive-clsi',
      },
      rootResourcePath: opts.root,
      resources: opts.sync === 'incremental' ? resources.filter(r => r.content !== undefined) : resources,
    },
  }
  const t0 = performance.now()
  const res = await fetch(`${BASE}/project/${projectId}/compile`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const wall = (performance.now() - t0) / 1000
  server.close()
  const json = await res.json().catch(() => null)
  const c = json?.compile ?? {}
  const pdf = (c.outputFiles ?? []).find(f => f.path === 'output.pdf')
  const s = await stats().catch(() => ({}))
  const summary = {
    label: opts.label,
    http: res.status,
    status: c.status,
    error: c.error,
    wallSeconds: Number(wall.toFixed(2)),
    latexRuns: c.stats?.['latex-runs'],
    latexRunsWithErrors: c.stats?.['latex-runs-with-errors'],
    isInitialCompile: c.stats?.isInitialCompile,
    pdfBytes: pdf?.size,
    timings: c.timings,
    buildId: c.buildId,
    memoryPeakMiB: s.memoryPeak ? Math.round(s.memoryPeak / 2 ** 20) : undefined,
    resources: body.compile.resources.length,
    outputFiles: (c.outputFiles ?? []).map(f => f.path),
  }
  console.log(JSON.stringify(summary, null, 2))
  if (pdf) {
    const r = await fetch(`${BASE}/project/${projectId}/build/${c.buildId}/output/output.pdf`, { headers: { range: 'bytes=0-7' } })
    console.log('range probe:', r.status, r.headers.get('content-range'), JSON.stringify(await r.text()))
  }
  return summary
}

const [cmd, ...args] = process.argv.slice(2)
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : def
}

if (cmd === 'compile') {
  const [dir, projectId, compiler] = args
  const r = await compile(path.resolve(dir), projectId, compiler, {
    timeout: Number(flag('timeout', 240)),
    sync: flag('sync', 'full'),
    root: flag('root', 'main.tex'),
    label: flag('label', path.basename(dir)),
  })
  process.exit(r.http === 200 ? 0 : 1)
} else if (cmd === 'aux-save') {
  const res = await fetch(`${BASE}/cloudleaf/aux/${args[0]}`)
  const buf = Buffer.from(await res.arrayBuffer())
  await fs.writeFile(args[1], buf)
  console.log(JSON.stringify({ http: res.status, files: res.headers.get('x-aux-files'), bytes: buf.length }))
} else if (cmd === 'aux-restore') {
  const res = await fetch(`${BASE}/cloudleaf/aux/${args[0]}${flag('force') ? '?force=1' : ''}`, { method: 'PUT', body: await fs.readFile(args[1]) })
  console.log(res.status, await res.text())
} else if (cmd === 'stats') {
  console.log(JSON.stringify(await stats(), null, 2))
} else if (cmd === 'sync-code') {
  const [pid, file, line] = args
  const res = await fetch(`${BASE}/project/${pid}/sync/code?file=${encodeURIComponent(file)}&line=${line}&column=0`)
  console.log(res.status, await res.text())
} else if (cmd === 'wordcount') {
  const [pid, file] = args
  const res = await fetch(`${BASE}/project/${pid}/wordcount?file=${encodeURIComponent(file)}`)
  console.log(res.status, await res.text())
} else {
  console.error('unknown command')
  process.exit(2)
}
