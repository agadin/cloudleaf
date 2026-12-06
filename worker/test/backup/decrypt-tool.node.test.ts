// Offline decryptor (tools/clbak-decrypt.mjs, plain Node) against files produced by the Worker's encryptor
// (worker/src/backup/format.ts) and split/manifested like BackupDO does (remote.ts buildManifest/backupPaths).
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { b64url, encryptAll, MODE_PASSPHRASE, MODE_STORED, pbkdf2, randomKey } from '../../src/backup/format'
import { backupPaths, buildManifest } from '../../src/backup/remote'

const root = decodeURIComponent(new URL('../../..', import.meta.url).pathname)
const TOOL = join(root, 'tools/clbak-decrypt.mjs')
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const T = Date.UTC(2026, 11, 5, 10, 15, 0)

let dir: string
let plainZip: Uint8Array
const key = randomKey()

/** Write `ct` as parts of `partSize` + manifest into `d`; returns the manifest path. */
function writeBackup(d: string, ct: Uint8Array, partSize: number, keyMode: 'stored' | 'passphrase', iterations: number | null) {
  const p = backupPaths(T)
  const parts = []
  for (let o = 0, i = 0; o < ct.length; o += partSize, i++) {
    const bytes = ct.subarray(o, o + partSize)
    parts.push({ name: p.part(i), offset: o, size: bytes.length, sha256: sha(bytes) })
    writeFileSync(join(d, p.part(i)), bytes)
  }
  const m = buildManifest({ t: T, size: ct.length, sha256: sha(ct), chunkSize: 4096, keyMode, keyFingerprint: 'x', iterations, projects: 2, parts })
  const mpath = join(d, `${p.id}.manifest.json`)
  writeFileSync(mpath, JSON.stringify(m, null, 2))
  return { mpath, part1: join(d, p.part(0)), id: p.id, parts }
}

function run(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', env: { ...process.env, ...env } })
  return { code: r.status, err: r.stderr }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'clbak-test-'))
  plainZip = zipSync({
    'cloudleaf-backup.json': strToU8('{"format":"cloudleaf-backup","version":1}'),
    'projects/a-Thesis/files/main.tex': strToU8('\\documentclass{book}\nÜnïcode ✓\n'),
    'projects/a-Thesis/files/fig.png': [new Uint8Array(randomBytes(150_000)), { level: 0 }],
  })
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('tools/clbak-decrypt.mjs', () => {
  it('decrypts a split backup via its manifest, via part001, and as one joined file', async () => {
    const ct = await encryptAll({ mode: MODE_STORED, master: key }, plainZip, 4096)
    const d = mkdtempSync(join(dir, 'ok-'))
    const { mpath, part1, parts } = writeBackup(d, ct, 50_000, 'stored', null)
    expect(parts.length).toBeGreaterThan(2)

    const out1 = join(d, 'out1.zip')
    execFileSync(process.execPath, [TOOL, '--key', b64url(key), '--out', out1, mpath], { stdio: 'pipe' })
    expect(new Uint8Array(readFileSync(out1))).toEqual(plainZip)
    expect(new TextDecoder().decode(unzipSync(new Uint8Array(readFileSync(out1)))['projects/a-Thesis/files/main.tex'])).toContain('Ünïcode ✓')

    const out2 = join(d, 'out2.zip')
    expect(run(['--out', out2, part1], { CLBAK_KEY: b64url(key) }).code).toBe(0)
    expect(sha(readFileSync(out2))).toBe(sha(plainZip))

    const joined = join(d, 'joined.clbak')
    writeFileSync(joined, ct)
    const r = run([joined], { CLBAK_KEY: b64url(key) })
    expect(r.code).toBe(0)
    expect(sha(readFileSync(join(d, 'joined.zip')))).toBe(sha(plainZip))
  })

  it('fails cleanly on a wrong key, tampering, a corrupted part and truncation (no output left behind)', async () => {
    const ct = await encryptAll({ mode: MODE_STORED, master: key }, plainZip, 4096)
    const d = mkdtempSync(join(dir, 'bad-'))
    const { mpath, part1, parts } = writeBackup(d, ct, 50_000, 'stored', null)
    const out = join(d, 'out.zip')

    let r = run(['--key', b64url(randomKey()), '--out', out, mpath])
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/different key/)

    // flip one byte in part 2: the manifest check catches it; without the manifest, GCM does
    const p2 = join(d, parts[1].name)
    const orig = readFileSync(p2)
    const bad = Buffer.from(orig)
    bad[100] ^= 1
    writeFileSync(p2, bad)
    r = run(['--key', b64url(key), '--out', out, mpath])
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/does not match the manifest/)
    r = run(['--key', b64url(key), '--out', out, part1])
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/modified or corrupted/)
    writeFileSync(p2, orig)

    // drop the last part → truncation detected even though every remaining chunk is authentic
    rmSync(join(d, parts.at(-1)!.name))
    r = run(['--key', b64url(key), '--out', out, part1])
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/incomplete|truncated/)
    r = run(['--key', b64url(key), '--out', out, mpath])
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/missing part/)
    expect(existsSync(out)).toBe(false)
    expect(existsSync(out + '.partial')).toBe(false)
  })

  it('decrypts passphrase-mode backups (PBKDF2-SHA256 600k)', async () => {
    const kdfSalt = new Uint8Array(16).fill(7)
    const master = await pbkdf2('correct horse battery staple', kdfSalt, 600_000)
    const ct = await encryptAll({ mode: MODE_PASSPHRASE, master, kdfSalt, iterations: 600_000 }, plainZip, 4096)
    const d = mkdtempSync(join(dir, 'pass-'))
    const { mpath } = writeBackup(d, ct, 1_000_000, 'passphrase', 600_000)
    const out = join(d, 'out.zip')
    expect(run(['--out', out, mpath], { CLBAK_PASSPHRASE: 'correct horse battery staple' }).code).toBe(0)
    expect(sha(readFileSync(out))).toBe(sha(plainZip))
    const r = run(['--passphrase', 'wrong', '--out', join(d, 'x.zip'), mpath])
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/wrong passphrase/)
  })
})
