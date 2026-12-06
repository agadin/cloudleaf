/** api module: Access auth middleware + HTTP backend (dashboard, file tree, uploads, blobs, settings, tags, chat, review). */
import { Hono } from 'hono'
import type { AppEnv } from '../contracts'
import { chatApp } from './routes/chat'
import { foldersApp } from './routes/folders'
import { cloudleafSettingsApp } from './routes/cloudleaf-settings'
import { pagesApp } from './routes/pages'
import { projectsApp } from './routes/projects'
import { searchApp } from './routes/search'
import { sharingApp } from './routes/sharing'
import { stubsApp } from './routes/stubs'
import { treeApp } from './routes/tree'
import { userApp } from './routes/user'

export { authMiddleware, csrfTokenFor, getCsrfToken, setRootDispatcher } from './auth'
export { D1ProjectStore, projectStore } from './project-store'

export const apiApp = new Hono<AppEnv>()
apiApp.route('/', treeApp) // before projectsApp/pagesApp: contains /internal/blob and /project/:id/:type/:entityId/*
apiApp.route('/', sharingApp) // invites, members, leave, transfer-ownership, /user/contacts
apiApp.route('/', projectsApp)
apiApp.route('/', chatApp)
apiApp.route('/', foldersApp) // /api/cloudleaf/folders*
apiApp.route('/', searchApp) // /api/cloudleaf/search*
apiApp.route('/', userApp)
apiApp.route('/', stubsApp)
apiApp.route('/', cloudleafSettingsApp) // /settings + /api/cloudleaf/settings/* (Cloudleaf settings)
apiApp.route('/', pagesApp)
