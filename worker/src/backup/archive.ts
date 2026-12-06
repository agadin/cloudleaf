/**
 * Plaintext archive (zip) of all of a user's projects — the content of a .clbak file.
 *
 *   README.txt
 *   projects/<projectId>-<name>/files/<path>      docs (deflated) and binary files (stored, streamed from R2)
 *   projects/<projectId>-<name>/project.json      settings, tree (every entity, with the zip entry holding its bytes),
 *                                                 tags, archived/trashed state, history labels
 *   projects/<projectId>-<name>/history/changes-NNNNNN.json   optional: full edit history (archival only)
 *   tags.json                                     the user's tags
 *   dashboard/<table>.json                        dashboard folder tables, if present (generic dump)
 *   cloudleaf-backup.json                         index: format, createdAt, projects [{id, name, dir}] (written last)
 *
 * A binary used by several projects is stored once; later entities point at the first entry.
 */
import { strToU8 } from 'fflate'
import type { Env } from '../contracts'
import { R2Keys } from '../contracts'
import { projectDO } from '../api/do'
import { StreamingZip, safeZipName, type ZipSink } from '../api/projects-lib'
import { loadTree } from '../api/project-store'
import type { ProjectRow } from '../api/db'

export const ARCHIVE_FORMAT = 'cloudleaf-backup'
export const ARCHIVE_VERSION = 1
export const INDEX_NAME = 'cloudleaf-backup.json'
const EMPTY_BLOB_HASH = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'

export interface ArchiveEntity {
  type: 'doc' | 'file' | 'folder'
  path: string
  /** zip entry holding the bytes (docs/files) */
  zip?: string
  hash?: string
  size?: number
  linkedFileData?: unknown
  /** file bytes were missing in R2 at backup time */
  missing?: boolean
}

export interface ArchiveProject {
  format: typeof ARCHIVE_FORMAT
  id: string
  name: string
  description: string
  compiler: string
  imageName: string | null
  spellCheckLanguage: string
  png2pdf: boolean
  referenceFormat: string | null
  rootDocPath: string | null
  mainBibliographyDocPath: string | null
  created: number
  lastUpdated: number
  archived: boolean
  trashed: boolean
  tags: string[]
  labels: Array<{ comment: string; version: number; createdAt: number }>
  entities: ArchiveEntity[]
  historyFiles: string[]
}

export interface ArchiveIndex {
  format: typeof ARCHIVE_FORMAT
  version: number
  createdAt: number
  app: 'Cloudleaf'
  includesHistory: boolean
  projects: Array<{ id: string; name: string; dir: string }>
}

export interface ArchiveProgress {
  (done: number, total: number, text: string): Promise<void> | void
}

export const projectDir = (p: { id: string; name: string }) => `projects/${p.id}-${safeZipName(p.name).slice(0, 60)}`

const README = `Cloudleaf backup archive
========================

projects/<id>-<name>/files/      the files of each project, as in the editor
projects/<id>-<name>/project.json  settings, folder structure, tags and labels
cloudleaf-backup.json            index of all projects

Restore inside Cloudleaf: Settings -> Backups -> Restore.
`

export async function ownedProjectRows(env: Env, userId: string): Promise<ProjectRow[]> {
  return (await env.DB.prepare('SELECT * FROM projects WHERE owner_id = ? AND deleted_at IS NULL ORDER BY created').bind(userId).all<ProjectRow>()).results
}

/** Writes the archive to `sink` (streamed). Returns the number of projects. */
export async function writeArchive(env: Env, userId: string, opts: { includeHistory: boolean; now?: number }, sink: ZipSink, progress?: ArchiveProgress): Promise<{ projects: number }> {
  const zip = new StreamingZip(sink)
  const rows = await ownedProjectRows(env, userId)
  const createdAt = opts.now ?? Date.now()

  // estimate work (bytes) for progress: blob sizes + a flat amount per project
  const sizes = await env.DB.prepare(
    `SELECT COALESCE(SUM(e.size), 0) AS s FROM entities e JOIN projects p ON p.id = e.project_id
     WHERE p.owner_id = ? AND p.deleted_at IS NULL AND e.deleted = 0 AND e.type = 'file'`,
  )
    .bind(userId)
    .first<{ s: number }>()
  const total = (sizes?.s ?? 0) + rows.length * 50_000 + 1
  let done = 0

  await zip.addBytes('README.txt', strToU8(README))

  // tags & per-user project state
  const tags = (await env.DB.prepare('SELECT id, name, color FROM tags WHERE user_id = ?').bind(userId).all<{ id: string; name: string; color: string | null }>()).results
  const tagProjects = (
    await env.DB.prepare('SELECT tp.tag_id, tp.project_id FROM tag_projects tp JOIN tags t ON t.id = tp.tag_id WHERE t.user_id = ?').bind(userId).all<{ tag_id: string; project_id: string }>()
  ).results
  const tagName = new Map(tags.map(t => [t.id, t.name]))
  const tagsOf = new Map<string, string[]>()
  for (const tp of tagProjects) {
    const n = tagName.get(tp.tag_id)
    if (n) tagsOf.set(tp.project_id, [...(tagsOf.get(tp.project_id) ?? []), n])
  }
  const states = new Map(
    (await env.DB.prepare('SELECT project_id, archived, trashed FROM project_user_state WHERE user_id = ?').bind(userId).all<{ project_id: string; archived: number; trashed: number }>()).results.map(
      r => [r.project_id, r],
    ),
  )

  const written = new Map<string, string>() // blob hash -> zip entry
  const index: ArchiveIndex = { format: ARCHIVE_FORMAT, version: ARCHIVE_VERSION, createdAt, app: 'Cloudleaf', includesHistory: opts.includeHistory, projects: [] }

  for (const p of rows) {
    const dir = projectDir(p)
    index.projects.push({ id: p.id, name: p.name, dir })
    await progress?.(done, total, `Archiving “${p.name}”`)
    const tree = await loadTree(env.DB, p.id)
    const stub = await projectDO(env, p.id)
    const docs = await stub.getAllDocs()
    const entities: ArchiveEntity[] = []
    let rootDocPath: string | null = null
    let mainBibPath: string | null = null
    for (const e of tree.all()) {
      if (e.parent_id == null) continue
      const path = tree.path(e.id)
      if (e.id === p.root_doc_id) rootDocPath = path
      if (e.id === p.main_bibliography_doc_id) mainBibPath = path
      if (e.type === 'folder') {
        entities.push({ type: 'folder', path })
      } else if (e.type === 'doc') {
        const lines = docs[e.id]?.lines ?? (await stub.getDoc(e.id))?.lines ?? ['']
        const name = `${dir}/files/${path}`
        await zip.addBytes(name, strToU8(lines.join('\n')))
        entities.push({ type: 'doc', path, zip: name })
      } else if (e.hash) {
        const lfd = e.linked_file_data_json ? JSON.parse(e.linked_file_data_json) : undefined
        const ent: ArchiveEntity = { type: 'file', path, hash: e.hash, size: e.size ?? 0, ...(lfd ? { linkedFileData: lfd } : {}) }
        const prev = written.get(e.hash)
        if (prev) ent.zip = prev
        else {
          const name = `${dir}/files/${path}`
          const obj = await env.BLOBS.get(R2Keys.blob(e.hash))
          if (obj) {
            await zip.addStream(name, obj.body)
            written.set(e.hash, name)
            ent.zip = name
          } else if (e.hash === EMPTY_BLOB_HASH) {
            await zip.addBytes(name, new Uint8Array(0), false)
            written.set(e.hash, name)
            ent.zip = name
          } else ent.missing = true
        }
        done += e.size ?? 0
        entities.push(ent)
      }
    }
    const historyFiles: string[] = []
    if (opts.includeHistory) {
      let since = 0
      for (let page = 1; ; page++) {
        const { changes, hasMore } = await stub.getHistoryChanges(since, 500)
        if (!changes.length) break
        const name = `${dir}/history/changes-${String(page).padStart(6, '0')}.json`
        await zip.addBytes(name, strToU8(JSON.stringify(changes)))
        historyFiles.push(name)
        since = changes[changes.length - 1].version
        if (!hasMore) break
      }
    }
    const labels = (
      await env.DB.prepare('SELECT comment, version, created_at FROM history_labels WHERE project_id = ? ORDER BY created_at').bind(p.id).all<{ comment: string; version: number; created_at: number }>()
    ).results.map(l => ({ comment: l.comment, version: l.version, createdAt: l.created_at }))
    const st = states.get(p.id)
    const meta: ArchiveProject = {
      format: ARCHIVE_FORMAT,
      id: p.id,
      name: p.name,
      description: p.description,
      compiler: p.compiler,
      imageName: p.image_name,
      spellCheckLanguage: p.spell_check_language,
      png2pdf: !!p.png2pdf,
      referenceFormat: p.reference_format,
      rootDocPath,
      mainBibliographyDocPath: mainBibPath,
      created: p.created,
      lastUpdated: p.last_updated,
      archived: !!st?.archived,
      trashed: !!st?.trashed,
      tags: tagsOf.get(p.id) ?? [],
      labels,
      entities,
      historyFiles,
    }
    await zip.addBytes(`${dir}/project.json`, strToU8(JSON.stringify(meta, null, 1)))
    done += 50_000
  }

  await zip.addBytes('tags.json', strToU8(JSON.stringify(tags.map(t => ({ name: t.name, color: t.color, projects: tagProjects.filter(tp => tp.tag_id === t.id).map(tp => tp.project_id) })), null, 1)))
  for (const [table, rowsOf] of await dashboardTables(env, userId)) await zip.addBytes(`dashboard/${table}.json`, strToU8(JSON.stringify(rowsOf, null, 1)))
  await zip.addBytes(INDEX_NAME, strToU8(JSON.stringify(index, null, 1)))
  await zip.end()
  await progress?.(total, total, 'Archive complete')
  return { projects: rows.length }
}

/**
 * Dashboard folders (written to tolerate schema changes): dump every table whose
 * name mentions "folder" (except the file tree) that has a user_id column, restricted to this user.
 */
async function dashboardTables(env: Env, userId: string): Promise<Array<[string, unknown[]]>> {
  const out: Array<[string, unknown[]]> = []
  try {
    const tables = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%folder%' AND name NOT LIKE '\\_%' ESCAPE '\\'").all<{ name: string }>()).results
    for (const { name } of tables) {
      if (!/^[A-Za-z0-9_]+$/.test(name)) continue
      const cols = (await env.DB.prepare(`PRAGMA table_info(${name})`).all<{ name: string }>()).results.map(c => c.name)
      if (cols.includes('user_id')) out.push([name, (await env.DB.prepare(`SELECT * FROM ${name} WHERE user_id = ?`).bind(userId).all()).results])
      else if (cols.includes('owner_id')) out.push([name, (await env.DB.prepare(`SELECT * FROM ${name} WHERE owner_id = ?`).bind(userId).all()).results])
    }
  } catch (e) {
    console.warn('backup: dashboard folder dump skipped', (e as Error)?.message)
  }
  return out
}
