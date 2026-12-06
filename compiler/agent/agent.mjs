// Cloudleaf compile-container agent (no dependencies, Node >= 24).
// Listens on 127.0.0.1:3020; nginx exposes it under /cloudleaf/ on :8080.
//
//   GET  /cloudleaf/aux/:projectId          -> tar of latexmk intermediates in the compile dir (204 if none)
//   PUT  /cloudleaf/aux/:projectId[?force=1] -> restore such a tar into the compile dir.
//                                              Without force it is a no-op when the compile dir
//                                              already holds a synced project (container is warm).
//   GET  /cloudleaf/stats                   -> {memoryPeak, memoryCurrent, uptime, disk...}
//
// Only allow-listed, regular files are ever written (no symlinks, no path traversal),
// and inputs listed in clsi's .project-sync-state are never packed.
import http from 'node:http'
import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'

const PORT = Number(process.env.CLOUDLEAF_AGENT_PORT || 3020)
const COMPILES = process.env.CLSI_COMPILES_PATH || '/data/compiles'
const MAX_FILE = 32 * 1024 * 1024
const MAX_TOTAL = 64 * 1024 * 1024
const PROJECT_RE = /^[0-9a-f]{24}(-[0-9a-f]{24})?$/

// Files worth carrying across a container sleep. They are all preserved by clsi's
// full sync (ResourceWriter.isExtraneousFile keeps output.*, *.aux, _minted*, *.md5...).
const AUX_RE = new RegExp(
  [
    String.raw`^output\.(aux|toc|lof|lot|loa|lol|out|bbl|bcf|blg|run\.xml|fdb_latexmk|fls|nav|snm|vrb|` +
      String.raw`glo|gls|glg|glsdefs|ist|acn|acr|alg|idx|ind|ilg|nlo|nls|xdy|thm|brf|tdo|maf|mtc\d*|ptc\d*|stc\d*|synctex\.gz)$`,
    String.raw`^[^/]+(/[^/]+)*\.aux$`, // \include'd chapters
    String.raw`(^|/)_minted[^/]*/[^/]+$`, // minted v2/v3 cache
    String.raw`\.(pygtex|pygstyle)$`,
    String.raw`^output-.*\.(pdf|md5|dpth)$`, // tikz externalize
    String.raw`-eps-converted-to\.pdf$`,
  ].join('|')
)

export function isAuxPath(rel) {
  if (!rel || rel.startsWith('/') || rel.split('/').some(p => p === '..' || p === '' || p === '.')) return false
  if (rel.startsWith('.')) return false
  return AUX_RE.test(rel)
}

async function readSyncState(dir) {
  try {
    const txt = await fs.readFile(path.join(dir, '.project-sync-state'), 'utf8')
    return txt.split('\n').filter(l => l && !l.startsWith('stateHash:'))
  } catch {
    return null
  }
}

async function walk(root, rel = '', out = []) {
  let entries
  try {
    entries = await fs.readdir(path.join(root, rel), { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) await walk(root, r, out)
    else if (e.isFile()) out.push(r)
  }
  return out
}

async function collectAux(dir) {
  const inputs = new Set((await readSyncState(dir)) ?? [])
  const files = []
  let total = 0
  for (const rel of await walk(dir)) {
    if (inputs.has(rel) || !isAuxPath(rel)) continue
    const st = await fs.lstat(path.join(dir, rel))
    if (!st.isFile() || st.size > MAX_FILE || total + st.size > MAX_TOTAL) continue
    total += st.size
    files.push(rel)
  }
  return { files, total }
}

function run(cmd, args, opts = {}) {
  return spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], ...opts })
}

async function handleGetAux(res, dir) {
  const { files, total } = await collectAux(dir)
  if (files.length === 0) {
    res.writeHead(204).end()
    return
  }
  const tar = run('tar', ['-cf', '-', '--no-recursion', '-C', dir, '-T', '-'])
  tar.stdin.end(files.join('\n') + '\n')
  res.writeHead(200, {
    'content-type': 'application/x-tar',
    'x-aux-files': String(files.length),
    'x-aux-bytes': String(total),
  })
  tar.stderr.on('data', d => process.stderr.write(d))
  await pipeline(tar.stdout, res)
}

async function handlePutAux(req, res, dir, force) {
  const state = await readSyncState(dir)
  if (state && !force) {
    // compile dir is live; never overwrite newer state with a stale snapshot
    req.resume()
    return json(res, 200, { restored: 0, skipped: 'warm' })
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aux-'))
  try {
    const tar = run('tar', ['-xf', '-', '-C', tmp, '--no-same-owner', '--no-same-permissions', '--no-overwrite-dir'])
    let stderr = ''
    tar.stderr.on('data', d => (stderr += d))
    const exited = new Promise(resolve => tar.on('close', resolve))
    await pipeline(req, tar.stdin)
    const code = await exited
    if (code !== 0) return json(res, 400, { error: 'bad tar', stderr: stderr.slice(0, 500) })
    let restored = 0
    let bytes = 0
    for (const rel of await walk(tmp)) {
      if (!isAuxPath(rel)) continue
      const src = path.join(tmp, rel)
      const st = await fs.lstat(src)
      if (!st.isFile() || st.size > MAX_FILE || bytes + st.size > MAX_TOTAL) continue
      const dst = path.join(dir, rel)
      if (!dst.startsWith(dir + path.sep)) continue
      await fs.mkdir(path.dirname(dst), { recursive: true })
      await fs.copyFile(src, dst)
      restored++
      bytes += st.size
    }
    return json(res, 200, { restored, bytes })
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

async function readCgroup(name) {
  try {
    return (await fs.readFile(`/sys/fs/cgroup/${name}`, 'utf8')).trim()
  } catch {
    return null
  }
}

async function handleStats(res) {
  const toNum = v => (v == null || v === 'max' ? v : Number(v))
  let disk = null
  try {
    const s = await fs.statfs('/data')
    disk = { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize }
  } catch {}
  return json(res, 200, {
    memoryPeak: toNum(await readCgroup('memory.peak')),
    memoryCurrent: toNum(await readCgroup('memory.current')),
    memoryMax: toNum(await readCgroup('memory.max')),
    cpus: os.availableParallelism(),
    uptime: process.uptime(),
    disk,
  })
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://agent')
    const m = url.pathname.match(/^\/cloudleaf\/aux\/([^/]+)$/)
    if (m) {
      if (!PROJECT_RE.test(m[1])) return json(res, 400, { error: 'bad project id' })
      const dir = path.join(COMPILES, m[1])
      if (req.method === 'GET') return await handleGetAux(res, dir)
      if (req.method === 'PUT') {
        await fs.mkdir(dir, { recursive: true })
        return await handlePutAux(req, res, dir, url.searchParams.get('force') === '1')
      }
      return json(res, 405, { error: 'method not allowed' })
    }
    if (url.pathname === '/cloudleaf/stats' && req.method === 'GET') return await handleStats(res)
    return json(res, 404, { error: 'not found' })
  } catch (err) {
    console.error('agent error', err)
    if (!res.headersSent) json(res, 500, { error: String(err?.message ?? err) })
    else res.destroy(err)
  }
})

if (process.env.CLOUDLEAF_AGENT_NO_LISTEN !== '1') {
  server.listen(PORT, '127.0.0.1', () => console.log(`cloudleaf agent listening on 127.0.0.1:${PORT}`))
}
