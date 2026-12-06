/**
 * What the chat route needs from the rest of the Worker: an access check and the live doc contents.
 * Default implementation uses the ProjectStore (D1) and ProjectDO (live OT state, so
 * unsaved edits by collaborators are included). Tests swap it with setChatProjectSource().
 */
import type { Env } from '../contracts'
import { getProject, permissionsFor, projectStore } from '../api/project-store'
import { projectDO } from '../api/do'

export interface ChatProjectSource {
  canAccess(env: Env, userId: string, projectId: string): Promise<boolean>
  /** All editable docs of the project with their paths (text files only). */
  listDocs(env: Env, projectId: string): Promise<Array<{ path: string; lines: string[] }>>
}

const defaultSource: ChatProjectSource = {
  async canAccess(env, userId, projectId) {
    const project = await getProject(env.DB, projectId)
    if (!project) return false
    return (await permissionsFor(env.DB, project, userId)) !== null
  },
  async listDocs(env, projectId) {
    const [entities, docs] = await Promise.all([
      projectStore(env).listEntities(projectId),
      projectDO(env, projectId).then(s => s.getAllDocs()),
    ])
    const out: Array<{ path: string; lines: string[] }> = []
    for (const e of entities) {
      if (e.type !== 'doc') continue
      const d = docs[e.id]
      if (d) out.push({ path: e.path, lines: d.lines })
    }
    return out
  },
}

let source: ChatProjectSource = defaultSource

export function chatProjectSource(): ChatProjectSource {
  return source
}

/** Test hook: replace (or reset with no argument) the project source. */
export function setChatProjectSource(s?: ChatProjectSource): void {
  source = s ?? defaultSource
}
