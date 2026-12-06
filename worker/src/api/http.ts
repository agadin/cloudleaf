/** Hono helpers shared by api routers: error handling, project access checks, body parsing. */
import { Hono, type Context } from 'hono'
import type { AppEnv } from '../contracts'
import type { ProjectRow } from './db'
import { ApiError, type Ctx } from './ops'
import { getProject, permissionsFor, type PermissionsLevel } from './project-store'

export type C = Context<AppEnv>

export function router() {
  const r = new Hono<AppEnv>()
  r.onError(errorHandler)
  return r
}

export function errorHandler(err: Error, c: C) {
  if (err instanceof ApiError) {
    if (err.body == null) return c.body(null, err.status as any)
    return c.json(err.body as any, err.status as any)
  }
  console.error('api error', c.req.method, c.req.path, err)
  return c.json({ message: 'internal error' }, 500)
}

export type Need = 'read' | 'review' | 'write' | 'owner'
const rank: Record<PermissionsLevel, number> = { readOnly: 0, review: 1, readAndWrite: 2, owner: 3 }
const needRank: Record<Need, number> = { read: 0, review: 1, write: 2, owner: 3 }

/** Loads the project and checks the current user's access level (404 if missing or no access, 403 if too low). */
export async function requireProject(c: C, projectId: string, need: Need = 'read'): Promise<{ project: ProjectRow; level: PermissionsLevel }> {
  const project = await getProject(c.env.DB, projectId)
  if (!project) throw new ApiError(404, { message: 'project not found' })
  const level = await permissionsFor(c.env.DB, project, c.var.user.id)
  if (!level) throw new ApiError(404, { message: 'project not found' })
  if (rank[level] < needRank[need]) throw new ApiError(403, { message: 'forbidden' })
  return { project, level }
}

export const opCtx = (c: C, projectId: string, emit = true): Ctx => ({ env: c.env, projectId, userId: c.var.user.id, emit })

export async function jsonBody<T = Record<string, any>>(c: C): Promise<T> {
  try {
    const b = await c.req.json()
    return (b && typeof b === 'object' ? b : {}) as T
  } catch {
    return {} as T
  }
}

export const isHexId = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{24}$/.test(s)
