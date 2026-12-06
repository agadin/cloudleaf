/**
 * Git tree hashing from a flat `path → blob sha` map (all blobs mode 100644), byte-identical to what
 * GitHub computes for trees created via POST /git/trees. Used to skip unchanged (sub)trees without
 * listing them remotely.
 */

const te = new TextEncoder()

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

async function sha1Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-1', bytes)
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('')
}

type Node = { blobs: Map<string, string>; dirs: Map<string, Node> }

function build(files: Iterable<[string, string]>): Node {
  const root: Node = { blobs: new Map(), dirs: new Map() }
  for (const [path, sha] of files) {
    const parts = path.split('/')
    let n = root
    for (const p of parts.slice(0, -1)) {
      let c = n.dirs.get(p)
      if (!c) n.dirs.set(p, (c = { blobs: new Map(), dirs: new Map() }))
      n = c
    }
    n.blobs.set(parts[parts.length - 1], sha)
  }
  return root
}

function cmpBytes(a: Uint8Array, b: Uint8Array) {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return a.length - b.length
}

/** Computes the sha of every tree; returns map dirPath ('' = root) → sha. */
export async function treeShas(files: Iterable<[string, string]>): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const hashNode = async (n: Node, prefix: string): Promise<string> => {
    const entries: Array<{ key: Uint8Array; mode: string; name: string; sha: string }> = []
    for (const [name, sha] of n.blobs) entries.push({ key: te.encode(name), mode: '100644', name, sha })
    for (const [name, child] of n.dirs) {
      const sha = await hashNode(child, prefix ? `${prefix}/${name}` : name)
      entries.push({ key: te.encode(name + '/'), mode: '40000', name, sha })
    }
    entries.sort((a, b) => cmpBytes(a.key, b.key))
    const chunks: Uint8Array[] = []
    let len = 0
    for (const e of entries) {
      const head = te.encode(`${e.mode} ${e.name}\0`)
      const sha = hexToBytes(e.sha)
      chunks.push(head, sha)
      len += head.length + sha.length
    }
    const header = te.encode(`tree ${len}\0`)
    const buf = new Uint8Array(header.length + len)
    buf.set(header, 0)
    let off = header.length
    for (const c of chunks) {
      buf.set(c, off)
      off += c.length
    }
    const sha = await sha1Hex(buf)
    out.set(prefix, sha)
    return sha
  }
  await hashNode(build(files), '')
  return out
}

export async function treeSha(files: Iterable<[string, string]>): Promise<string> {
  return (await treeShas(files)).get('')!
}

/** sha of the empty tree */
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
