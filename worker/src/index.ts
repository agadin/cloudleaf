// Composition only — feature logic lives in the feature modules.
import { Hono } from 'hono'
import type { AppEnv, Env } from './contracts'
import { authMiddleware, apiApp } from './api'
import { realtimeApp } from './project-do/routes'
import { compileApp } from './compiler/routes'
import { aiApp } from './ai/routes'
import { historyApp } from './history/routes'
import { gitsyncApp } from './gitsync/routes'
import { templatesApp } from './templates/routes'
import { backupApp } from './backup/routes'
import { syncApp } from './sync'
import { authApp } from './auth'

export { ProjectDO } from './project-do'
export { CompilerDO } from './compiler'
export { CompilerBlobGateway } from './compiler/outbound'
export { GitSyncDO } from './gitsync'
export { BackupDO } from './backup'

const app = new Hono<AppEnv>()

// Static build assets (hashed js/css/fonts/images) bypass auth-dependent logic but still sit behind CF Access.
app.get('/js/*', c => c.env.ASSETS.fetch(c.req.raw))
app.get('/stylesheets/*', c => c.env.ASSETS.fetch(c.req.raw))
app.get('/fonts/*', c => c.env.ASSETS.fetch(c.req.raw))
app.get('/img/*', c => c.env.ASSETS.fetch(c.req.raw))
app.get('/assets/*', c => c.env.ASSETS.fetch(c.req.raw))
app.get('/images/*', c => c.env.ASSETS.fetch(c.req.raw))
app.get('/socket.io/socket.io.js', c => c.env.ASSETS.fetch(c.req.raw))
app.get('/favicon*', c => c.env.ASSETS.fetch(c.req.raw))

app.use('*', authMiddleware)
app.route('/', authApp)     // password mode: /login, /logout, /setup-admin, /invite, /reset, /admin/users (Access mode: falls through)
app.route('/', realtimeApp) // /socket.io/*
app.route('/', compileApp)  // /project/:id/compile, /project/:id/build/*, sync, etc.
app.route('/', aiApp)       // /api/cloudleaf/ai/*
app.route('/', historyApp)
app.route('/', gitsyncApp)
app.route('/', templatesApp)
app.route('/', backupApp)
app.route('/', syncApp)
app.route('/', apiApp)      // everything else, incl. HTML pages

app.notFound(c => c.env.ASSETS.fetch(c.req.raw))

export default { fetch: app.fetch } satisfies ExportedHandler<Env>
