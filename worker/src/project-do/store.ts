/**
 * ProjectStore access for the realtime module.
 *
 * The real implementation lives in worker/src/api/project-store.ts and is used by
 * default. `stubProjectStore` (owner access to anything, empty tree) remains for tests and for
 * running the realtime module standalone; override via setProjectStoreFactory.
 */
import type { Env, ObjectId, ProjectEntity, ProjectStore, SessionUser } from '../contracts'
import { projectStore } from '../api/project-store'

export type ProjectStoreFactory = (env: Env) => ProjectStore

/** STUB: grants owner access to any project and returns a minimal (empty-tree) project model. */
export const stubProjectStore: ProjectStoreFactory = () => ({
  async listEntities(_projectId: ObjectId): Promise<ProjectEntity[]> {
    return []
  },
  async buildJoinProjectJson(projectId: ObjectId, user: SessionUser) {
    const owner = { _id: user.id, first_name: user.firstName, last_name: user.lastName, email: user.email, privileges: 'owner', signUpDate: new Date(0).toISOString() }
    return {
      permissionsLevel: 'owner' as const,
      project: {
        _id: projectId,
        name: 'Untitled',
        rootDoc_id: null,
        mainBibliographyDoc_id: null,
        rootFolder: [{ _id: projectId, name: 'rootFolder', folders: [], fileRefs: [], docs: [] }],
        publicAccesLevel: 'private',
        dropboxEnabled: false,
        compiler: 'pdflatex',
        description: '',
        spellCheckLanguage: 'en',
        referenceFormat: 'bibtex',
        png2pdf: false,
        deletedByExternalDataSource: false,
        imageName: '',
        owner,
        members: [],
        invites: [],
        features: {
          collaborators: -1, versioning: true, dropbox: false, compileTimeout: 240, compileGroup: 'standard',
          templates: true, references: true, referencesSearch: true, mendeley: false, trackChanges: true,
          trackChangesVisible: true, symbolPalette: true,
        },
        trackChangesState: false,
      },
    }
  },
  async touchProject() {},
})

const defaultFactory: ProjectStoreFactory = env => projectStore(env)
let override: ProjectStoreFactory | null = null

export function setProjectStoreFactory(f: ProjectStoreFactory | null) {
  override = f
}

export function getProjectStore(env: Env): ProjectStore {
  return (override ?? defaultFactory)(env)
}
