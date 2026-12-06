/** Access to ProjectDO RPC. Overridable so tests can inject a mock. */
import type { Env, ObjectId, ProjectDORpc } from '../contracts'

export type ProjectDOFactory = (env: Env, projectId: ObjectId) => ProjectDORpc

const defaultFactory: ProjectDOFactory = (env, projectId) =>
  env.PROJECT_DO.getByName(projectId) as unknown as ProjectDORpc

let factory: ProjectDOFactory = defaultFactory

/** Test hook: replace (or reset with no argument) the ProjectDO stub factory. */
export function setProjectDOFactory(f?: ProjectDOFactory) {
  factory = f ?? defaultFactory
}

/** Returns an initialised ProjectDO stub for the project. */
export async function projectDO(env: Env, projectId: ObjectId): Promise<ProjectDORpc> {
  const stub = factory(env, projectId)
  await stub.init(projectId)
  return stub
}

/** Emit a socket.io room event (EditorRealTimeController.emitToRoom equivalent). */
export async function emitToRoom(env: Env, projectId: ObjectId, event: string, ...args: unknown[]) {
  const stub = await projectDO(env, projectId)
  await stub.emitToRoom(event, ...args)
}
