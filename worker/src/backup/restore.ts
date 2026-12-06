/**
 * Import a decrypted backup archive (see archive.ts) as new projects. Resumable per project: the caller persists
 * `ImportState` after each project; a project left half-imported by a crash is soft-deleted and redone.
 */
import type { Env, SessionUser } from '../contracts'
import { R2Keys } from '../contracts'
import { newObjectId } from '../lib/ids'
import { addDoc, addFileWithHash, createProjectRow, mkdirp, type Ctx } from '../api/ops'
import { loadTree } from '../api/project-store'
import { ARCHIVE_FORMAT, INDEX_NAME, type ArchiveIndex, type ArchiveProject } from './archive'
import type { ZipReader } from './zip-reader'

export interface ImportState {
  done: Array<{ old: string; new: string; name: string }>
  current: { old: string; new: string } | null
}

const td = new TextDecoder()
const MAX_NAME = 150

export function restoredName(name: string, keepNames: boolean, t: number) {
  if (keepNames) return name.slice(0, MAX_NAME)
  const suffix = ` (restored ${new Date(t).toISOString().slice(0, 10)})`
  return name.slice(0, MAX_NAME - suffix.length) + suffix
}

/**
 * Pipe `src` through a git-blob SHA-1 (header uses the declared `size`). `digest` resolves once the stream is fully
 * consumed; `length` is the number of bytes actually seen. A digest only counts as verified when `length === size`.
 */
function gitSha1Stream(size: number, src: ReadableStream<Uint8Array>): { stream: ReadableStream<Uint8Array>; digest: Promise<{ hash: string; length: number }> } {
  const ds = new crypto.DigestStream('SHA-1')
  const w = ds.getWriter()
  const header = w.write(new TextEncoder().encode(`blob ${size}\0`))
  let length = 0
  const t = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, ctl) {
      await header
      length += chunk.byteLength
      await w.write(chunk)
      ctl.enqueue(chunk)
    },
    async flush() {
      await header
      await w.close()
    },
  })
  const digest = ds.digest.then(d => ({ hash: [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join(''), length }))
  return { stream: src.pipeThrough(t), digest }
}

/** Hash an archive entry without keeping its bytes; throws unless it is exactly the blob `hash`. */
async function verifyEntry(zip: ZipReader, entry: string, size: number, hash: string): Promise<number> {
  const { stream, digest } = gitSha1Stream(size, await zip.stream(entry))
  await stream.pipeTo(new WritableStream())
  const d = await digest
  if (d.length !== size || d.hash !== hash) throw new Error(`Backup file ${entry} does not match its recorded hash.`)
  return d.length
}

/**
 * Make sure R2 holds the blob `hash`, from the archive entry. The hash declared in the archive is never trusted: the
 * entry is always streamed and checked against it before the caller may reference the blob (even when R2 already has
 * it — otherwise a crafted archive could claim another tenant's blob). Unverified bytes are never written under the
 * blob key. Returns the verified byte length.
 */
async function ensureBlob(env: Env, zip: ZipReader, entry: string, hash: string): Promise<number> {
  const key = R2Keys.blob(hash)
  const e = zip.entries.get(entry)
  if (!e) throw new Error(`Backup archive is missing ${entry}`)
  const size = await verifyEntry(zip, entry, e.size, hash)
  if (await env.BLOBS.head(key)) return size
  // second pass uploads (the archive is immutable staging, but re-verify; a mismatch here removes what was written)
  const { stream, digest } = gitSha1Stream(size, await zip.stream(entry))
  const fixed = new FixedLengthStream(size)
  await Promise.all([stream.pipeTo(fixed.writable), env.BLOBS.put(key, fixed.readable)])
  const d = await digest
  if (d.length !== size || d.hash !== hash) {
    await env.BLOBS.delete(key)
    throw new Error(`Backup file ${entry} does not match its recorded hash.`)
  }
  return size
}

export async function readIndex(zip: ZipReader): Promise<ArchiveIndex> {
  if (!zip.has(INDEX_NAME)) throw new Error('The decrypted file is not a Cloudleaf backup archive.')
  const idx = await zip.json<ArchiveIndex>(INDEX_NAME)
  if (idx.format !== ARCHIVE_FORMAT || idx.version !== 1) throw new Error('Unsupported Cloudleaf backup archive version.')
  return idx
}

async function importProject(env: Env, owner: SessionUser, zip: ZipReader, dir: string, name: string, onCreated: (id: string) => Promise<void>): Promise<string> {
  const meta = await zip.json<ArchiveProject>(`${dir}/project.json`)
  const { projectId, rootFolderId } = await createProjectRow(env, owner, name, {
    compiler: meta.compiler,
    imageName: meta.imageName,
    spellCheckLanguage: meta.spellCheckLanguage,
    description: meta.description ?? '',
  })
  await onCreated(projectId)
  const ctx: Ctx = { env, projectId, userId: owner.id, emit: false }
  const tree = await loadTree(env.DB, projectId)
  const split = (p: string) => {
    const i = p.lastIndexOf('/')
    return i < 0 ? { dir: '', base: p } : { dir: p.slice(0, i), base: p.slice(i + 1) }
  }
  for (const ent of meta.entities) {
    const { dir: parentPath, base } = split(ent.path)
    if (ent.type === 'folder') {
      await mkdirp(ctx, tree, rootFolderId, ent.path)
      continue
    }
    const parent = await mkdirp(ctx, tree, rootFolderId, parentPath)
    if (tree.childNamed(parent, base)) continue
    if (ent.type === 'doc') {
      const text = ent.zip ? td.decode(await zip.bytes(ent.zip)) : ''
      await addDoc(ctx, tree, parent, base, text.split('\n'), 'restore')
    } else if (ent.type === 'file' && ent.hash && ent.zip && !ent.missing) {
      const size = await ensureBlob(env, zip, ent.zip, ent.hash)
      await env.DB.prepare('INSERT OR IGNORE INTO project_blobs (project_id, hash, byte_length) VALUES (?, ?, ?)').bind(projectId, ent.hash, size).run()
      await addFileWithHash(ctx, tree, parent, base, ent.hash, size, 'restore', ent.linkedFileData ?? null)
    }
  }
  const idOf = (p: string | null) => (p ? tree.findByPath(p)?.id ?? null : null)
  await env.DB.prepare('UPDATE projects SET root_doc_id = ?, main_bibliography_doc_id = ?, reference_format = ?, png2pdf = ? WHERE id = ?')
    .bind(idOf(meta.rootDocPath), idOf(meta.mainBibliographyDocPath), meta.referenceFormat ?? null, meta.png2pdf ? 1 : 0, projectId)
    .run()
  // tags (matched by name, created when missing) and archived/trashed state
  for (const tag of meta.tags ?? []) {
    let row = await env.DB.prepare('SELECT id FROM tags WHERE user_id = ? AND name = ?').bind(owner.id, tag).first<{ id: string }>()
    if (!row) {
      row = { id: newObjectId() }
      await env.DB.prepare('INSERT INTO tags (id, user_id, name, color) VALUES (?, ?, ?, NULL)').bind(row.id, owner.id, tag).run()
    }
    await env.DB.prepare('INSERT OR IGNORE INTO tag_projects (tag_id, project_id) VALUES (?, ?)').bind(row.id, projectId).run()
  }
  if (meta.archived || meta.trashed) {
    await env.DB.prepare('INSERT OR REPLACE INTO project_user_state (project_id, user_id, archived, trashed) VALUES (?, ?, ?, ?)')
      .bind(projectId, owner.id, meta.archived ? 1 : 0, meta.trashed ? 1 : 0)
      .run()
  }
  return projectId
}

/**
 * Import every project not yet in `state.done`. Calls `save` after each step; returns 'yield' when
 * `shouldYield()` says the invocation should stop (between projects), else 'done'.
 */
export async function importArchive(
  env: Env,
  owner: SessionUser,
  zip: ZipReader,
  state: ImportState,
  opts: { keepNames: boolean; now: number },
  save: (s: ImportState, progress: number, text: string) => Promise<void>,
  shouldYield: () => boolean,
): Promise<'done' | 'yield'> {
  const idx = await readIndex(zip)
  if (state.current) {
    // half-imported project from an interrupted run: hide it and redo
    await env.DB.prepare('UPDATE projects SET deleted_at = ? WHERE id = ? AND owner_id = ?').bind(Date.now(), state.current.new, owner.id).run()
    state.current = null
  }
  const doneOld = new Set(state.done.map(d => d.old))
  const todo = idx.projects.filter(p => !doneOld.has(p.id))
  for (const p of todo) {
    if (shouldYield()) return 'yield'
    const name = restoredName(p.name, opts.keepNames, opts.now)
    await save(state, state.done.length / Math.max(1, idx.projects.length), `Restoring “${p.name}” (${state.done.length + 1}/${idx.projects.length})`)
    const id = await importProject(env, owner, zip, p.dir, name, async id => {
      state.current = { old: p.id, new: id }
      await save(state, state.done.length / Math.max(1, idx.projects.length), `Restoring “${p.name}” (${state.done.length + 1}/${idx.projects.length})`)
    })
    state.done.push({ old: p.id, new: id, name })
    state.current = null
    await save(state, state.done.length / Math.max(1, idx.projects.length), `Restored ${state.done.length}/${idx.projects.length} projects`)
  }
  return 'done'
}
