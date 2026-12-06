/** Test-only Worker entry: ProjectDO + realtimeApp behind a fake auth middleware (x-test-user header). */
import { Hono } from 'hono'
import type { AppEnv, Env, SessionUser } from '../../src/contracts'
import { realtimeApp } from '../../src/project-do/routes'
import { setProjectStoreFactory, stubProjectStore } from '../../src/project-do/store'
export { ProjectDO } from '../../src/project-do'

/** Tests may set globalThis.__testPermissions[userId] = 'readOnly' | ... | null (no access). */
const perms = ((globalThis as Record<string, unknown>).__testPermissions ??= {}) as Record<string, string | null>
setProjectStoreFactory(env => {
  const base = stubProjectStore(env)
  return {
    ...base,
    async buildJoinProjectJson(projectId: string, user: SessionUser) {
      const res = await base.buildJoinProjectJson(projectId, user)
      if (user.id in perms) {
        const p = perms[user.id]
        if (p == null) return null
        return { ...res!, permissionsLevel: p as 'owner' }
      }
      return res
    },
  }
})

const app = new Hono<AppEnv>()
app.use('*', async (c, next) => {
  const u = c.req.header('x-test-user')
  if (u) c.set('user', JSON.parse(u))
  await next()
})
app.route('/', realtimeApp)
export default { fetch: app.fetch } satisfies ExportedHandler<Env>
