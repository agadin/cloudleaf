/** Test-only Worker entry mirroring worker/src/index.ts: auth middleware → authApp → realtime → sync → api, real ProjectDO. */
import { Hono } from 'hono'
import type { AppEnv, Env } from '../../src/contracts'
import { authMiddleware, apiApp, setRootDispatcher } from '../../src/api'
import { authApp } from '../../src/auth'
import { realtimeApp } from '../../src/project-do/routes'
import { syncApp } from '../../src/sync'
export { ProjectDO } from '../../src/project-do'

export const app = new Hono<AppEnv>()
app.use('*', authMiddleware)
app.route('/', authApp)
app.route('/', realtimeApp)
app.route('/', syncApp)
app.route('/', apiApp)
setRootDispatcher((req, e, ctx) => Promise.resolve(app.fetch(req, e, ctx)))

export default { fetch: app.fetch } satisfies ExportedHandler<Env>
