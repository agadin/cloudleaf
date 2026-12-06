/** Test-only Worker entry: exports GitSyncDO and serves authMiddleware + gitsyncApp. */
import { Hono } from 'hono'
import type { AppEnv, Env } from '../../src/contracts'
import { authMiddleware } from '../../src/api'
import { gitsyncApp } from '../../src/gitsync/routes'
export { GitSyncDO } from '../../src/gitsync'

export const app = new Hono<AppEnv>()
app.use('*', authMiddleware)
app.route('/', gitsyncApp)
export default { fetch: app.fetch } satisfies ExportedHandler<Env>
