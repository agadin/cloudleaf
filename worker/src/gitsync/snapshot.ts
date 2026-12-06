/** Current project content as git blobs: docs from ProjectDO (text, inline), files from R2 (binary, by hash). */
import type { Env, ObjectId } from '../contracts'
import { R2Keys } from '../contracts'
import { projectDO } from '../api/do'
import { projectStore } from '../api/project-store'
import { docText, gitBlobHash } from '../lib/hash'

export interface LocalFile {
  path: string
  sha: string
  /** utf-8 text for docs; undefined for binary files (bytes are read from R2 on demand) */
  text?: string
  size: number
}

export interface ProjectSnapshot {
  projectId: ObjectId
  files: Map<string, LocalFile> // key = path relative to the project root
}

export class SnapshotError extends Error {}

export async function projectSnapshot(env: Env, projectId: ObjectId): Promise<ProjectSnapshot> {
  const [entities, docs] = await Promise.all([
    projectStore(env).listEntities(projectId),
    projectDO(env, projectId).then(s => s.getAllDocs()),
  ])
  const files = new Map<string, LocalFile>()
  for (const e of entities) {
    if (e.type === 'doc') {
      const d = docs[e.id]
      if (!d) throw new SnapshotError(`content of ${e.path} is not available`)
      const text = docText(d.lines)
      const bytes = new TextEncoder().encode(text)
      files.set(e.path, { path: e.path, sha: await gitBlobHash(bytes), text, size: bytes.byteLength })
    } else if (e.type === 'file') {
      if (!e.hash) throw new SnapshotError(`file ${e.path} has no content hash`)
      files.set(e.path, { path: e.path, sha: e.hash, size: e.size ?? 0 })
    }
  }
  return { projectId, files }
}

export async function readBlob(env: Env, sha: string): Promise<Uint8Array> {
  const obj = await env.BLOBS.get(R2Keys.blob(sha))
  if (!obj) throw new SnapshotError(`blob ${sha} is missing from storage`)
  return new Uint8Array(await obj.arrayBuffer())
}

/** Folder-safe slug for the backup repo ("My Thesis (v2)" → "my-thesis-v2"). */
export function slugify(name: string): string {
  const s = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '')
  return s || 'project'
}

/** Stable, unique slugs: oldest project keeps the bare slug, later duplicates get "-<last 6 of id>". */
export function assignSlugs(projects: Array<{ id: string; name: string; created: number }>): Map<string, string> {
  const sorted = [...projects].sort((a, b) => a.created - b.created || a.id.localeCompare(b.id))
  const used = new Set<string>()
  const out = new Map<string, string>()
  for (const p of sorted) {
    let s = slugify(p.name)
    if (used.has(s)) s = `${s}-${p.id.slice(-6)}`
    used.add(s)
    out.set(p.id, s)
  }
  return out
}
