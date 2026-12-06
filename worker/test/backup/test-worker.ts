/** Test-only Worker entry: exports BackupDO and serves authMiddleware + backupApp (+ gitsync routes for the PAT). */
import { Hono } from 'hono'
import type { AppEnv, Env } from '../../src/contracts'
import { authMiddleware } from '../../src/api'
import { backupApp } from '../../src/backup/routes'
import { gitsyncApp } from '../../src/gitsync/routes'
export { BackupDO } from '../../src/backup/do'

export const app = new Hono<AppEnv>()
app.use('*', authMiddleware)
app.route('/', backupApp)
app.route('/', gitsyncApp)
export default { fetch: app.fetch } satisfies ExportedHandler<Env>
