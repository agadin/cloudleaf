#!/usr/bin/env node
// Cloudleaf offline backup decryptor — Node.js 18+, no dependencies.
//
// Decrypts a Cloudleaf `.clbak` backup into the plain zip archive of all projects, without Cloudleaf.
//
//   node clbak-decrypt.mjs --key <recovery key>      [--out backup.zip] <input>
//   node clbak-decrypt.mjs --passphrase <passphrase> [--out backup.zip] <input>
//   (or set CLBAK_KEY / CLBAK_PASSPHRASE in the environment to keep secrets out of shell history;
//    with neither, the key/passphrase is read from the terminal)
//
// <input> is one of:
//   cloudleaf-<time>.manifest.json  — parts listed in the manifest are read from the same folder and their
//                                     SHA-256 checksums verified (recommended)
//   cloudleaf-<time>.clbak.part001  — this and the following .part002, .part003 … files
//   cloudleaf-<time>.clbak          — a single file (e.g. parts joined with `cat`)
//
// Format (.clbak v1, see worker/src/backup/format.ts): 80-byte header, then AES-256-GCM chunks;
// file key = HKDF-SHA256(master, fileSalt, "cloudleaf clbak v1 file key"); master = recovery key or
// PBKDF2-HMAC-SHA256(passphrase, kdfSalt, iterations). Nonce = prefix(8) || uint32be(counter);
// AAD = header || finalFlag. Any modification, reordering or truncation makes decryption fail.

import { createDecipheriv, createHash, hkdfSync, pbkdf2Sync } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const MAGIC = Buffer.from([0x43, 0x4c, 0x42, 0x41, 0x4b, 0x1a])
const HEADER_LEN = 80
const TAG_LEN = 16
const FILE_KEY_INFO = Buffer.from('cloudleaf clbak v1 file key')
const FP_DOMAIN = Buffer.from('cloudleaf-backup-key-fingerprint-v1\0')

class Fail extends Error {}

function usage(code = 2) {
  console.error('usage: node clbak-decrypt.mjs (--key <recovery key> | --passphrase <passphrase>) [--out <file.zip>] <manifest.json | file.clbak | file.clbak.part001>')
  process.exit(code)
}

function parseArgs(argv) {
  const o = { key: process.env.CLBAK_KEY, passphrase: process.env.CLBAK_PASSPHRASE, out: null, input: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--key') o.key = argv[++i]
    else if (a === '--passphrase') o.passphrase = argv[++i]
    else if (a === '--out' || a === '-o') o.out = argv[++i]
    else if (a === '--help' || a === '-h') usage(0)
    else if (!o.input) o.input = a
    else usage()
  }
  if (!o.input) usage()
  return o
}

function fromB64url(s) {
  const clean = s.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  return Buffer.from(clean, 'base64')
}

function ask(question) {
  return new Promise(resolve => {
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    rl.question(question, a => {
      rl.close()
      resolve(a)
    })
  })
}

function fingerprintDigest(master) {
  return createHash('sha256').update(FP_DOMAIN).update(master).digest()
}

function parseHeader(b) {
  if (b.length < HEADER_LEN || !b.subarray(0, 6).equals(MAGIC)) throw new Fail('not a Cloudleaf backup (.clbak) file')
  if (b[6] !== 1) throw new Fail(`unsupported .clbak version ${b[6]}`)
  const h = {
    mode: b[7],
    chunkSize: b.readUInt32BE(8),
    iterations: b.readUInt32BE(12),
    kdfSalt: b.subarray(16, 32),
    fileSalt: b.subarray(32, 48),
    keyId: b.subarray(48, 56),
    noncePrefix: b.subarray(56, 64),
    raw: Buffer.from(b.subarray(0, HEADER_LEN)),
  }
  if (h.mode !== 1 && h.mode !== 2) throw new Fail('unknown key mode in header')
  if (h.chunkSize < 1024 || h.chunkSize > 64 * 1024 * 1024) throw new Fail('invalid chunk size in header')
  if (h.mode === 2 && (h.iterations < 100000 || h.iterations > 10000000)) throw new Fail('invalid KDF parameters in header')
  return h
}

/** ordered list of input files (+ expected sizes/sha256 when a manifest is given) */
function resolveInputs(input) {
  if (input.endsWith('.json')) {
    const m = JSON.parse(readFileSync(input, 'utf8'))
    if (m.format !== 'clbak-manifest') throw new Fail('not a Cloudleaf backup manifest')
    const dir = dirname(input)
    return {
      manifest: m,
      files: m.parts.map(p => {
        const f = join(dir, p.name)
        if (!existsSync(f)) throw new Fail(`missing part ${p.name} (download every part next to the manifest)`)
        return { path: f, size: p.size, sha256: p.sha256 }
      }),
    }
  }
  const m = /^(.*\.part)(\d{3,})$/.exec(input)
  if (m) {
    const files = []
    const width = m[2].length
    for (let i = Number(m[2]); ; i++) {
      const f = `${m[1]}${String(i).padStart(width, '0')}`
      if (!existsSync(f)) break
      files.push({ path: f })
    }
    return { manifest: null, files }
  }
  return { manifest: null, files: [{ path: input }] }
}

async function main() {
  const o = parseArgs(process.argv.slice(2))
  const { manifest, files } = resolveInputs(o.input)
  const out = o.out ?? join(dirname(files[0].path), basename(files[0].path).replace(/\.clbak(\.part\d+)?$/, '').replace(/\.manifest\.json$/, '') + '.zip')
  const partial = out + '.partial'

  let header = null
  let key = null
  let counter = 0
  let pending = []
  let pendingLen = 0
  let plainBytes = 0
  const whole = createHash('sha256')
  const sink = createWriteStream(partial)
  const write = buf =>
    new Promise((resolve, reject) => {
      plainBytes += buf.length
      sink.write(buf, err => (err ? reject(err) : resolve()))
    })

  const take = n => {
    const b = Buffer.concat(pending, pendingLen)
    pending = [b.subarray(n)]
    pendingLen = b.length - n
    return b.subarray(0, n)
  }

  const open = (ct, final) => {
    const nonce = Buffer.alloc(12)
    header.noncePrefix.copy(nonce, 0)
    nonce.writeUInt32BE(counter, 8)
    const d = createDecipheriv('aes-256-gcm', key, nonce)
    d.setAAD(Buffer.concat([header.raw, Buffer.from([final ? 1 : 0])]))
    d.setAuthTag(ct.subarray(ct.length - TAG_LEN))
    try {
      const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - TAG_LEN)), d.final()])
      counter++
      return pt
    } catch {
      if (final) throw new Fail('the backup is incomplete or was modified (final chunk failed authentication)')
      throw new Fail(`the backup was modified or corrupted (chunk ${counter} failed authentication)`)
    }
  }

  const initKey = async () => {
    header = parseHeader(take(HEADER_LEN))
    let master
    if (header.mode === 2) {
      let pass = o.passphrase
      if (pass == null) pass = await ask('Backup passphrase: ')
      process.stderr.write(`Deriving key (PBKDF2-SHA256, ${header.iterations} iterations)…\n`)
      master = pbkdf2Sync(Buffer.from(pass.normalize('NFC')), header.kdfSalt, header.iterations, 32, 'sha256')
    } else {
      let k = o.key
      if (k == null) k = await ask('Recovery key: ')
      master = fromB64url(k.trim())
      if (master.length !== 32) throw new Fail('the recovery key is not valid (expected 43 base64url characters)')
    }
    if (!fingerprintDigest(master).subarray(0, 8).equals(header.keyId)) {
      throw new Fail(header.mode === 2 ? 'wrong passphrase for this backup' : 'this backup was encrypted with a different key')
    }
    key = Buffer.from(hkdfSync('sha256', master, header.fileSalt, FILE_KEY_INFO, 32))
  }

  try {
    if (manifest) {
      // verify every part against the manifest first, so a damaged download is reported as such
      for (const f of files) {
        const h = createHash('sha256')
        let n = 0
        for await (const chunk of createReadStream(f.path, { highWaterMark: 1 << 20 })) {
          h.update(chunk)
          n += chunk.length
        }
        if (n !== f.size || h.digest('hex') !== f.sha256) throw new Fail(`part ${basename(f.path)} does not match the manifest checksum (re-download it)`)
      }
    }
    for (const f of files) {
      const partHash = createHash('sha256')
      let partSize = 0
      for await (const chunk of createReadStream(f.path, { highWaterMark: 1 << 20 })) {
        partHash.update(chunk)
        whole.update(chunk)
        partSize += chunk.length
        pending.push(chunk)
        pendingLen += chunk.length
        if (!header) {
          if (pendingLen < HEADER_LEN) continue
          await initKey()
        }
        const full = header.chunkSize + TAG_LEN
        while (pendingLen > full) await write(open(take(full), false))
      }
      if (f.sha256 && (partSize !== f.size || partHash.digest('hex') !== f.sha256)) throw new Fail(`part ${basename(f.path)} does not match the manifest checksum`)
    }
    if (!header) throw new Fail('the backup file is truncated (no header)')
    if (pendingLen < TAG_LEN || pendingLen > header.chunkSize + TAG_LEN) throw new Fail('the backup file is truncated')
    await write(open(take(pendingLen), true))
    if (manifest && whole.digest('hex') !== manifest.sha256) throw new Fail('the backup does not match the manifest checksum')
    await new Promise((resolve, reject) => sink.end(err => (err ? reject(err) : resolve())))
    renameSync(partial, out)
    console.error(`OK: decrypted ${plainBytes} bytes → ${out}`)
  } catch (e) {
    sink.destroy()
    rmSync(partial, { force: true })
    throw e
  }
}

main().catch(e => {
  console.error(`clbak-decrypt: ${e instanceof Fail ? e.message : e?.stack ?? e}`)
  process.exit(1)
})
