/**
 * Local end-to-end harness for the compiler module under `wrangler dev` (real workerd + real
 * container via Docker), without D1/ProjectDO: projects are seeded in memory by drive-harness.mjs.
 *   npx wrangler dev -c compiler/dev/wrangler.jsonc
 */
import { Hono } from 'hono'
import type { AppEnv, Env, ProjectEntity } from '../../worker/src/contracts'
import { R2Keys } from '../../worker/src/contracts'
import { compileApp, setCompileDeps } from '../../worker/src/compiler/routes'

export { CompilerDO } from '../../worker/src/compiler'
export { CompilerBlobGateway } from '../../worker/src/compiler/outbound'

interface Seed {
  name: string
  compiler: string
  entities: ProjectEntity[]
  docs: Record<string, { lines: string[]; version: number }>
}
const projects = new Map<string, Seed>()

setCompileDeps({
  getProject: async (_env, id) => {
    const p = projects.get(id)
    return p ? { id, name: p.name, compiler: p.compiler, rootDocId: null } : null
  },
  listEntities: async (_env, id) => projects.get(id)?.entities ?? [],
  getAllDocs: async (_env, id) => projects.get(id)?.docs ?? {},
})

const app = new Hono<AppEnv>()
app.put('/dev/blob/:hash', async c => {
  await c.env.BLOBS.put(R2Keys.blob(c.req.param('hash')), await c.req.arrayBuffer())
  return c.body(null, 204)
})
app.post('/dev/seed/:id', async c => {
  projects.set(c.req.param('id'), await c.req.json<Seed>())
  return c.body(null, 204)
})
app.get('/dev/status', async c => c.json(await (c.env.COMPILER_DO.getByName('compiler') as unknown as { status(): Promise<unknown> }).status()))
app.route('/', compileApp)

export default { fetch: app.fetch } satisfies ExportedHandler<Env>
