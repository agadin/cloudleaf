/**
 * Master search: D1 FTS5 index of doc contents + the query helpers behind
 * `GET /api/cloudleaf/search`. Table `doc_search` (migration 0500): one row per doc, trigram tokenizer.
 *
 * Writers:
 *  - ProjectDO marks edited docs dirty and calls `indexDocs` from its alarm (~10 s debounce).
 *  - `reindexProject` rebuilds a whole project from `ProjectDORpc.getAllDocs()` (lazy backfill for
 *    projects that were never indexed, see `search_index_state`).
 */
import type { Env } from '../contracts'
import { projectDO } from './do'

/** Only the first this-many characters of a doc are indexed (D1 caps a row at 2 MB). */
export const MAX_INDEXED_CHARS = 500_000
/** Statements per D1 batch. */
const BATCH = 50

export interface IndexDoc {
  id: string
  /** Full doc text, or null when the doc no longer exists (removes it from the index). */
  text: string | null
}

/** Replace the index rows of the given docs (null text = delete). */
export async function indexDocs(db: D1Database, projectId: string, docs: IndexDoc[]): Promise<void> {
  const stmts: D1PreparedStatement[] = []
  for (const d of docs) {
    stmts.push(db.prepare('DELETE FROM doc_search WHERE doc_id = ?').bind(d.id))
    if (d.text != null) {
      stmts.push(
        db.prepare('INSERT INTO doc_search (project_id, doc_id, content) VALUES (?, ?, ?)').bind(projectId, d.id, d.text.slice(0, MAX_INDEXED_CHARS)),
      )
    }
  }
  for (let i = 0; i < stmts.length; i += BATCH) await db.batch(stmts.slice(i, i + BATCH))
}

/** Rebuild the index for one project from the ProjectDO's docs and mark it indexed. */
export async function reindexProject(env: Env, projectId: string): Promise<number> {
  const all = await (await projectDO(env, projectId)).getAllDocs()
  const docs = Object.entries(all).map(([id, d]) => ({ id, text: d.lines.join('\n') }))
  await env.DB.prepare('DELETE FROM doc_search WHERE project_id = ?').bind(projectId).run()
  await indexDocs(env.DB, projectId, docs)
  await env.DB.prepare(
    'INSERT INTO search_index_state (project_id, indexed_at) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET indexed_at = excluded.indexed_at',
  )
    .bind(projectId, Date.now())
    .run()
  return docs.length
}

/** Drop a project's index rows (project deleted). */
export async function removeProjectFromIndex(db: D1Database, projectId: string): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM doc_search WHERE project_id = ?').bind(projectId),
    db.prepare('DELETE FROM search_index_state WHERE project_id = ?').bind(projectId),
  ])
}

// ---------------------------------------------------------------------------
// Query helpers

/** FTS5 query for a literal substring (trigram tokenizer: a quoted string matches as a substring). */
export const ftsPhrase = (q: string) => `"${q.replace(/"/g, '""')}"`

/** Escape LIKE wildcards (use with `ESCAPE '\\'`). */
export const likeEscape = (q: string) => q.replace(/[\\%_]/g, ch => `\\${ch}`)

export interface LineMatch {
  /** 1-based line number. */
  line: number
  /** The line (trimmed to a window around the first hit when long). */
  text: string
  /** [start, end) offsets of the hits inside `text`. */
  ranges: Array<[number, number]>
}

const SNIPPET_CHARS = 160

/** Find up to `limit` lines of `content` containing `q` (case-insensitive); also returns the total count. */
export function matchLines(content: string, q: string, limit = 5): { matches: LineMatch[]; total: number } {
  const needle = q.toLowerCase()
  const matches: LineMatch[] = []
  let total = 0
  if (!needle) return { matches, total }
  const lines = content.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const lower = raw.toLowerCase()
    let at = lower.indexOf(needle)
    if (at < 0) continue
    total++
    if (matches.length >= limit) continue
    // window around the first hit
    let start = 0
    let end = raw.length
    if (raw.length > SNIPPET_CHARS) {
      start = Math.max(0, Math.min(at - 40, raw.length - SNIPPET_CHARS))
      end = Math.min(raw.length, start + SNIPPET_CHARS)
    }
    const lead = start > 0 ? '…' : ''
    const text = lead + raw.slice(start, end) + (end < raw.length ? '…' : '')
    const ranges: Array<[number, number]> = []
    while (at >= 0 && at + needle.length <= end) {
      if (at >= start) ranges.push([at - start + lead.length, at - start + lead.length + needle.length])
      at = lower.indexOf(needle, at + needle.length)
    }
    matches.push({ line: i + 1, text, ranges })
  }
  return { matches, total }
}
