/** Test-only Worker entry: the real stack (Access dev auth → realtime → history → api) with a real ProjectDO. */
import { Hono } from 'hono'
import type { AppEnv, Env } from '../../src/contracts'
import { authMiddleware, apiApp, setRootDispatcher } from '../../src/api'
import { realtimeApp } from '../../src/project-do/routes'
import { historyApp } from '../../src/history/routes'
export { ProjectDO } from '../../src/project-do'

const app = new Hono<AppEnv>()
app.use('*', authMiddleware)
app.route('/', realtimeApp)
app.route('/', historyApp)
app.route('/', apiApp)
setRootDispatcher((req, e, ctx) => Promise.resolve(app.fetch(req, e, ctx)))

export default { fetch: app.fetch } satisfies ExportedHandler<Env>
