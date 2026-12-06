/** Project creation (blank/example/zip/clone) and zip export. */
import { strToU8, unzipSync, Zip, ZipDeflate, ZipPassThrough } from 'fflate'
import type { Env, SessionUser } from '../contracts'
import { R2Keys } from '../contracts'
import { getUserRow, spellCheckLanguageOf } from './db'
import { fileIntoDefaultFolder, getCloudleafSettings } from './routes/cloudleaf-settings'
import { projectDO } from './do'
import { EXAMPLE_FROG_JPG_BASE64, EXAMPLE_MAIN_TEX, EXAMPLE_SAMPLE_BIB, MAINBASIC_TEX } from './example-project-data'
import { classifyUpload, isCleanFilename, isValidRootDocName, shouldIgnorePath, textToLines } from './names'
import { addDoc, addFile, addFileWithHash, ApiError, createProjectRow, mkdirp, type Ctx } from './ops'
import { getProject, loadTree } from './project-store'

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

export function fillTemplate(tpl: string, data: { projectName: string; firstName: string; lastName: string }) {
  const now = new Date()
  const vals: Record<string, string> = {
    project_name: data.projectName,
    'user.first_name': data.firstName,
    'user.last_name': data.lastName,
    year: String(now.getUTCFullYear()),
    month: MONTHS[now.getUTCMonth()],
  }
  return tpl.replace(/<%=\s*([\w.]+)\s*%>/g, (m, k: string) => (k in vals ? vals[k] : m))
}

const b64ToBytes = (b64: string) => Uint8Array.from(atob(b64), ch => ch.charCodeAt(0))

async function userAttrs(env: Env, owner: SessionUser) {
  const [row, prefs] = await Promise.all([getUserRow(env.DB, owner.id), getCloudleafSettings(env.DB, owner.id)])
  // compiler: Settings → Compiler → "Default compiler" (routes/cloudleaf-settings.ts)
  return { spellCheckLanguage: row ? spellCheckLanguageOf(row) : 'en_US', compiler: prefs.defaultCompiler }
}

async function setRootDoc(env: Env, projectId: string, docId: string | null) {
  await env.DB.prepare('UPDATE projects SET root_doc_id = ? WHERE id = ?').bind(docId, projectId).run()
}

/** POST /project/new: template 'none' → basic project (mainbasic.tex), 'example' → example project. */
export async function createNewProject(env: Env, owner: SessionUser, name: string, template: 'none' | 'example' | 'blank' = 'none') {
  const { projectId, rootFolderId } = await createProjectRow(env, owner, name, await userAttrs(env, owner))
  await fileIntoDefaultFolder(env, owner.id, projectId) // Settings → Projects
  if (template === 'blank') return projectId
  const ctx: Ctx = { env, projectId, userId: owner.id, emit: false }
  const tree = await loadTree(env.DB, projectId)
  const fill = (t: string) => textToLines(fillTemplate(t, { projectName: name, firstName: owner.firstName, lastName: owner.lastName }))
  if (template === 'example') {
    const main = await addDoc(ctx, tree, rootFolderId, 'main.tex', fill(EXAMPLE_MAIN_TEX))
    await setRootDoc(env, projectId, main._id)
    await addDoc(ctx, tree, rootFolderId, 'sample.bib', fill(EXAMPLE_SAMPLE_BIB))
    await addFile(ctx, tree, rootFolderId, 'frog.jpg', b64ToBytes(EXAMPLE_FROG_JPG_BASE64))
  } else {
    const main = await addDoc(ctx, tree, rootFolderId, 'main.tex', fill(MAINBASIC_TEX))
    await setRootDoc(env, projectId, main._id)
  }
  return projectId
}

/** ProjectRootDocManager-ish: pick the shallowest root-doc-capable doc containing \documentclass, preferring main.tex. */
function pickRootDoc(docs: Array<{ id: string; path: string; text: string }>): string | null {
  const candidates = docs.filter(d => isValidRootDocName(d.path) && /^[^%\n]*\\documentclass/m.test(d.text))
  candidates.sort((a, b) => {
    const da = a.path.split('/').length, db = b.path.split('/').length
    if (da !== db) return da - db
    const ma = a.path.endsWith('main.tex') ? 0 : 1, mb = b.path.endsWith('main.tex') ? 0 : 1
    return ma - mb || a.path.localeCompare(b.path)
  })
  return candidates[0]?.id ?? null
}

/** POST /project/new/upload: create a project from a zip archive. */
export async function createProjectFromZip(env: Env, owner: SessionUser, name: string, zipBytes: Uint8Array): Promise<string> {
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(zipBytes)
  } catch {
    throw new ApiError(422, { success: false, error: 'invalid_zip_file' })
  }
  let paths = Object.keys(entries).filter(p => !p.endsWith('/') && !shouldIgnorePath(p))
  if (paths.length === 0) throw new ApiError(422, { success: false, error: 'zip_contents_too_large_or_empty' })
  // strip a single top-level directory (ArchiveManager.findTopLevelDirectory)
  const tops = new Set(paths.map(p => p.split('/')[0]))
  let prefix = ''
  if (tops.size === 1 && paths.every(p => p.includes('/'))) prefix = [...tops][0] + '/'
  const { projectId, rootFolderId } = await createProjectRow(env, owner, name, await userAttrs(env, owner))
  await fileIntoDefaultFolder(env, owner.id, projectId) // Settings → Projects
  const ctx: Ctx = { env, projectId, userId: owner.id, emit: false }
  const tree = await loadTree(env.DB, projectId)
  const docs: Array<{ id: string; path: string; text: string }> = []
  paths = paths.sort()
  for (const full of paths) {
    const rel = full.slice(prefix.length)
    const parts = rel.split('/').filter(Boolean)
    const fileName = parts.pop()!
    if (!isCleanFilename(fileName) || !parts.every(isCleanFilename)) continue
    const folderId = await mkdirp(ctx, tree, rootFolderId, parts.join('/'))
    if (tree.childNamed(folderId, fileName)) continue
    const bytes = entries[full]
    const kind = classifyUpload(fileName, bytes, null)
    if (kind.binary) {
      await addFile(ctx, tree, folderId, fileName, bytes)
    } else {
      const doc = await addDoc(ctx, tree, folderId, fileName, textToLines(kind.text), 'upload')
      docs.push({ id: doc._id, path: rel, text: kind.text })
    }
  }
  await setRootDoc(env, projectId, pickRootDoc(docs))
  return projectId
}

/** POST /project/:id/clone */
export async function cloneProject(env: Env, owner: SessionUser, sourceId: string, name: string): Promise<string> {
  const src = await getProject(env.DB, sourceId)
  if (!src) throw new ApiError(404, { message: 'project not found' })
  const srcTree = await loadTree(env.DB, sourceId)
  const srcDO = await projectDO(env, sourceId)
  const allDocs = await srcDO.getAllDocs()
  const { projectId, rootFolderId } = await createProjectRow(env, owner, name, {
    compiler: src.compiler,
    imageName: src.image_name,
    spellCheckLanguage: src.spell_check_language,
    description: src.description,
  })
  const ctx: Ctx = { env, projectId, userId: owner.id, emit: false }
  const tree = await loadTree(env.DB, projectId)
  const idMap = new Map<string, string>([[srcTree.root.id, rootFolderId]])
  const walk = async (srcFolderId: string) => {
    for (const e of srcTree.kids(srcFolderId)) {
      const parent = idMap.get(srcFolderId)!
      if (e.type === 'folder') {
        idMap.set(e.id, (await mkdirp(ctx, tree, parent, e.name)))
        await walk(e.id)
      } else if (e.type === 'doc') {
        const lines = allDocs[e.id]?.lines ?? (await srcDO.getDoc(e.id))?.lines ?? ['']
        idMap.set(e.id, (await addDoc(ctx, tree, parent, e.name, lines))._id)
      } else if (e.hash) {
        await env.DB.prepare('INSERT OR IGNORE INTO project_blobs (project_id, hash, byte_length) VALUES (?, ?, ?)').bind(projectId, e.hash, e.size ?? 0).run()
        const lfd = e.linked_file_data_json ? JSON.parse(e.linked_file_data_json) : null
        idMap.set(e.id, (await addFileWithHash(ctx, tree, parent, e.name, e.hash, e.size ?? 0, 'clone', lfd))._id)
      }
    }
  }
  await walk(srcTree.root.id)
  await env.DB.prepare('UPDATE projects SET root_doc_id = ?, main_bibliography_doc_id = ?, reference_format = ?, png2pdf = ? WHERE id = ?')
    .bind(src.root_doc_id ? idMap.get(src.root_doc_id) ?? null : null, src.main_bibliography_doc_id ? idMap.get(src.main_bibliography_doc_id) ?? null : null, src.reference_format, src.png2pdf, projectId)
    .run()
  return projectId
}

/** Sink for streamed zip bytes; `final` marks the last call. Awaiting it gives backpressure. */
export type ZipSink = (chunk: Uint8Array, final: boolean) => Promise<void>

/**
 * Streaming zip writer over fflate's `Zip`: entries are added one at a time and their bytes are
 * forwarded to `sink` as they are produced, so only the current chunk is held in memory.
 * Text is deflated; binaries (mostly already-compressed images/PDFs) are stored (no CPU cost).
 */
export class StreamingZip {
  private zip: Zip
  private queue: Uint8Array[] = []
  private error: unknown = null

  constructor(private sink: ZipSink) {
    this.zip = new Zip((err, chunk) => {
      if (err) this.error = err
      else if (chunk.length) this.queue.push(chunk)
    })
  }

  private async flush() {
    if (this.error) throw this.error
    while (this.queue.length) await this.sink(this.queue.shift()!, false)
  }

  async addBytes(path: string, data: Uint8Array, deflate = true) {
    const f = deflate ? new ZipDeflate(path, { level: 6 }) : new ZipPassThrough(path)
    this.zip.add(f)
    f.push(data, true)
    await this.flush()
  }

  async addStream(path: string, stream: ReadableStream<Uint8Array>) {
    const f = new ZipPassThrough(path)
    this.zip.add(f)
    const reader = stream.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      f.push(value, false)
      await this.flush()
    }
    f.push(new Uint8Array(0), true)
    await this.flush()
  }

  /** An entry whose content is streamed through the returned sink (used for zips of zips). */
  entrySink(path: string): ZipSink {
    const f = new ZipPassThrough(path)
    this.zip.add(f)
    return async (chunk, final) => {
      f.push(chunk, final)
      await this.flush()
    }
  }

  async end() {
    this.zip.end()
    await this.flush()
    await this.sink(new Uint8Array(0), true)
  }
}

/** Zip of the current project state (docs from ProjectDO, files streamed from R2 one at a time). */
export async function writeProjectZip(env: Env, projectId: string, sink: ZipSink): Promise<void> {
  const tree = await loadTree(env.DB, projectId)
  const stub = await projectDO(env, projectId)
  const docs = await stub.getAllDocs()
  const zip = new StreamingZip(sink)
  for (const e of tree.all()) {
    if (e.parent_id == null) continue
    const path = tree.path(e.id)
    if (e.type === 'doc') {
      const lines = docs[e.id]?.lines ?? (await stub.getDoc(e.id))?.lines ?? []
      await zip.addBytes(path, strToU8(lines.join('\n')))
    } else if (e.type === 'file' && e.hash) {
      const obj = await env.BLOBS.get(R2Keys.blob(e.hash))
      if (obj) await zip.addStream(path, obj.body)
      else if (e.hash === EMPTY_BLOB_HASH) await zip.addBytes(path, new Uint8Array(0), false)
    } else if (e.type === 'folder' && tree.kids(e.id).length === 0) {
      await zip.addBytes(path + '/', new Uint8Array(0), false)
    }
  }
  await zip.end()
}

const EMPTY_BLOB_HASH = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'

/** Collects a streamed zip into memory (tests / small callers). */
export async function buildProjectZip(env: Env, projectId: string): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  await writeProjectZip(env, projectId, async chunk => void (chunk.length && parts.push(chunk)))
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) out.set(p, (o += p.length) - p.length)
  return out
}

/**
 * Browser-side zip import, last step (POST /project/:id/import/finish): after the client has created
 * the project (POST /project/new/import) and uploaded every entry through /project/:id/upload,
 * pick the root doc like the server-side import does.
 */
export async function finishImport(env: Env, projectId: string): Promise<string | null> {
  const tree = await loadTree(env.DB, projectId)
  const stub = await projectDO(env, projectId)
  const all = await stub.getAllDocs()
  const docs = tree
    .all()
    .filter(e => e.type === 'doc')
    .map(e => ({ id: e.id, path: tree.path(e.id), text: (all[e.id]?.lines ?? []).join('\n') }))
  const root = pickRootDoc(docs)
  await setRootDoc(env, projectId, root)
  return root
}

export const safeZipName = (name: string) => name.replace(/[^\p{L}\p{N}_\- ]/gu, '_').trim() || 'project'
