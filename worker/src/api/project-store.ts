/** D1-backed ProjectStore (contracts.ts) + tree helpers used by the api routes. */
import type { Env, ObjectId, ProjectEntity, ProjectStore, SessionUser } from '../contracts'
import { getUserRow, iso, parseJson, PROJECT_FEATURES, type EntityRow, type ProjectRow, type UserRow } from './db'

export type PermissionsLevel = 'owner' | 'readAndWrite' | 'review' | 'readOnly'

/** In-memory view of a project's live (non-deleted) entity tree. */
export class Tree {
  byId = new Map<string, EntityRow>()
  children = new Map<string, EntityRow[]>()
  root: EntityRow

  constructor(rows: EntityRow[]) {
    let root: EntityRow | undefined
    for (const r of rows) {
      this.byId.set(r.id, r)
      if (r.parent_id == null && r.type === 'folder') root = r
    }
    // rows arrive in insertion (rowid) order, which is the order Overleaf keeps folder arrays in
    for (const r of rows) {
      if (r.parent_id == null) continue
      const list = this.children.get(r.parent_id) ?? []
      list.push(r)
      this.children.set(r.parent_id, list)
    }
    if (!root) throw new Error('project has no root folder')
    this.root = root
  }

  get(id: string | null | undefined) {
    return id ? this.byId.get(id) : undefined
  }
  folder(id: string | null | undefined) {
    const e = this.get(id)
    return e && e.type === 'folder' ? e : undefined
  }
  kids(id: string) {
    return this.children.get(id) ?? []
  }
  childNamed(parentId: string, name: string) {
    return this.kids(parentId).find(e => e.name === name)
  }
  /** Path without leading slash; "" for root. Entities in a detached subtree return null. */
  path(id: string): string {
    const parts: string[] = []
    let cur = this.byId.get(id)
    while (cur && cur.parent_id != null) {
      parts.unshift(cur.name)
      cur = this.byId.get(cur.parent_id)
    }
    return parts.join('/')
  }
  findByPath(path: string): EntityRow | undefined {
    let cur: EntityRow | undefined = this.root
    for (const part of path.split('/').filter(Boolean)) {
      if (!cur) return undefined
      cur = this.childNamed(cur.id, part)
    }
    return cur
  }
  /** The entity and everything beneath it. */
  subtree(id: string): EntityRow[] {
    const out: EntityRow[] = []
    const walk = (e: EntityRow) => {
      out.push(e)
      for (const k of this.kids(e.id)) walk(k)
    }
    const e = this.byId.get(id)
    if (e) walk(e)
    return out
  }
  isAncestorOrSelf(ancestorId: string, id: string): boolean {
    let cur = this.byId.get(id)
    while (cur) {
      if (cur.id === ancestorId) return true
      cur = cur.parent_id ? this.byId.get(cur.parent_id) : undefined
    }
    return false
  }
  count() {
    return this.byId.size - 1
  }
  all() {
    return [...this.byId.values()]
  }
}

// ---------- Overleaf model views (ProjectEditorHandler) ----------
export const docView = (e: EntityRow) => ({ _id: e.id, name: e.name })
export const fileView = (e: EntityRow) => ({
  _id: e.id,
  name: e.name,
  linkedFileData: parseJson<unknown>(e.linked_file_data_json, undefined),
  created: iso(e.created),
  hash: e.hash ?? undefined,
})
export interface FolderView {
  _id: string
  name: string
  folders: FolderView[]
  fileRefs: ReturnType<typeof fileView>[]
  docs: ReturnType<typeof docView>[]
}
export function folderView(tree: Tree, folder: EntityRow): FolderView {
  const kids = tree.kids(folder.id)
  return {
    _id: folder.id,
    name: folder.name,
    folders: kids.filter(k => k.type === 'folder').map(k => folderView(tree, k)),
    fileRefs: kids.filter(k => k.type === 'file').map(fileView),
    docs: kids.filter(k => k.type === 'doc').map(docView),
  }
}

const userModelView = (u: UserRow, privileges: string) => ({
  _id: u.id,
  first_name: u.first_name,
  last_name: u.last_name,
  email: u.email,
  privileges,
  signUpDate: iso(u.sign_up_date),
})

// ---------- queries ----------
export async function getProject(db: D1Database, projectId: string): Promise<ProjectRow | null> {
  if (!/^[0-9a-f]{24}$/.test(projectId)) return null
  return db.prepare('SELECT * FROM projects WHERE id = ? AND deleted_at IS NULL').bind(projectId).first<ProjectRow>()
}

export async function loadTree(db: D1Database, projectId: string): Promise<Tree> {
  const rs = await db.prepare('SELECT * FROM entities WHERE project_id = ? AND deleted = 0 ORDER BY rowid').bind(projectId).all<EntityRow>()
  return new Tree(rs.results)
}

export async function permissionsFor(db: D1Database, project: ProjectRow, userId: string): Promise<PermissionsLevel | null> {
  if (project.owner_id === userId) return 'owner'
  const m = await db
    .prepare('SELECT privilege FROM project_members WHERE project_id = ? AND user_id = ? AND pending = 0')
    .bind(project.id, userId)
    .first<{ privilege: string }>()
  if (!m) return null
  return (['readAndWrite', 'review', 'readOnly'] as const).find(p => p === m.privilege) ?? 'readOnly'
}

export function buildProjectModelView(
  project: ProjectRow,
  tree: Tree,
  owner: UserRow | null,
  members: Array<{ user: UserRow; privilege: string }>,
  invites: Array<{ id: string; email: string; privileges: string }>,
) {
  return {
    _id: project.id,
    name: project.name,
    rootDoc_id: project.root_doc_id ?? undefined,
    mainBibliographyDoc_id: project.main_bibliography_doc_id ?? undefined,
    rootFolder: [folderView(tree, tree.root)],
    publicAccesLevel: project.public_access_level,
    dropboxEnabled: false,
    compiler: project.compiler,
    description: project.description,
    spellCheckLanguage: project.spell_check_language,
    referenceFormat: project.reference_format ?? undefined,
    png2pdf: !!project.png2pdf,
    deletedByExternalDataSource: false,
    imageName: project.image_name ?? undefined,
    owner: owner ? userModelView(owner, 'owner') : { _id: project.owner_id },
    members: members.map(m => userModelView(m.user, m.privilege)),
    invites: invites.map(i => ({ _id: i.id, email: i.email, privileges: i.privileges })),
    features: { ...PROJECT_FEATURES },
    trackChangesState: parseJson<boolean | Record<string, boolean>>(project.track_changes_json, false),
  }
}

export class D1ProjectStore implements ProjectStore {
  constructor(private env: Pick<Env, 'DB'>) {}

  async listEntities(projectId: ObjectId): Promise<ProjectEntity[]> {
    const tree = await loadTree(this.env.DB, projectId)
    return tree.all().map(e => ({
      id: e.id,
      type: e.type,
      name: e.name,
      parentId: e.parent_id,
      path: tree.path(e.id),
      hash: e.hash ?? undefined,
      size: e.size ?? undefined,
      created: iso(e.created)!,
      linkedFileData: parseJson<unknown>(e.linked_file_data_json, undefined),
    }))
  }

  async buildJoinProjectJson(projectId: ObjectId, user: SessionUser) {
    const db = this.env.DB
    const project = await getProject(db, projectId)
    if (!project) return null
    const permissionsLevel = await permissionsFor(db, project, user.id)
    if (!permissionsLevel) return null
    const [tree, owner, memberRows, inviteRows] = await Promise.all([
      loadTree(db, projectId),
      getUserRow(db, project.owner_id),
      db
        .prepare('SELECT u.*, m.privilege AS m_privilege FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = ?')
        .bind(projectId)
        .all<UserRow & { m_privilege: string }>(),
      db.prepare('SELECT id, email, privileges FROM project_invites WHERE project_id = ?').bind(projectId).all<{ id: string; email: string; privileges: string }>(),
    ])
    const members = memberRows.results.map(r => ({ user: r as UserRow, privilege: r.m_privilege }))
    return { project: buildProjectModelView(project, tree, owner, members, inviteRows.results), permissionsLevel }
  }

  async touchProject(projectId: ObjectId, userId: ObjectId): Promise<void> {
    await this.env.DB.prepare('UPDATE projects SET last_updated = ?, last_updated_by = ? WHERE id = ?').bind(Date.now(), userId, projectId).run()
  }
}

/** Factory for other modules (realtime/compiler): `projectStore(env).buildJoinProjectJson(...)`. */
export const projectStore = (env: Pick<Env, 'DB'>): ProjectStore & D1ProjectStore => new D1ProjectStore(env)
