import { env } from 'cloudflare:test'
import { Hono } from 'hono'
import type { AppEnv, DocState, Env, ProjectDORpc } from '../../src/contracts'
import { authMiddleware, apiApp, csrfTokenFor, setRootDispatcher } from '../../src/api'
import { setProjectDOFactory } from '../../src/api/do'
import { invalidateUserCache } from '../../src/api/auth'

export type Call = { projectId: string; method: string; args: unknown[] }

/** In-memory ProjectDO double: stores doc lines, records every RPC call. */
export class MockProjectDOs {
  calls: Call[] = []
  docs = new Map<string, Map<string, DocState>>()

  factory = (_env: Env, projectId: string): ProjectDORpc => {
    const docs = this.docs.get(projectId) ?? new Map<string, DocState>()
    this.docs.set(projectId, docs)
    const rec = (method: string, args: unknown[]) => this.calls.push({ projectId, method, args })
    return {
      init: async (...a) => void rec('init', a),
      emitToRoom: async (...a) => void rec('emitToRoom', a),
      emitToDoc: async (...a) => void rec('emitToDoc', a),
      createDoc: async (docId, lines, userId) => {
        rec('createDoc', [docId, lines, userId])
        docs.set(docId, { lines, version: 0, ranges: {} })
      },
      deleteDoc: async docId => {
        rec('deleteDoc', [docId])
        docs.delete(docId)
      },
      getDoc: async docId => docs.get(docId) ?? null,
      setDocLines: async (docId, lines, userId, source) => {
        rec('setDocLines', [docId, lines, userId, source])
        const d = docs.get(docId)
        if (d) docs.set(docId, { ...d, lines, version: d.version + 1 })
      },
      getAllDocs: async () => Object.fromEntries([...docs].map(([k, v]) => [k, { lines: v.lines, version: v.version }])),
      acceptChanges: async (...a) => void rec('acceptChanges', a),
      rejectChanges: async (...a) => void rec('rejectChanges', a),
      deleteComment: async (...a) => void rec('deleteComment', a),
      destroy: async () => void rec('destroy', []),
      historyVersion: async () => 0,
      getHistoryChanges: async () => ({ changes: [], hasMore: false }),
      recordHistoryChange: async (...a) => (rec('recordHistoryChange', a), 0),
      getRanges: async () => [],
      connectedCount: async () => 0,
    }
  }

  emits(projectId?: string) {
    return this.calls.filter(c => c.method === 'emitToRoom' && (!projectId || c.projectId === projectId)).map(c => c.args)
  }
  reset() {
    this.calls = []
  }
}

export const testApp = new Hono<AppEnv>()
testApp.use('*', authMiddleware)
testApp.route('/', apiApp)
setRootDispatcher((req, e, ctx) => Promise.resolve(testApp.fetch(req, e, ctx)))

export function setup(envOverrides: Partial<Env> = {}) {
  const dos = new MockProjectDOs()
  setProjectDOFactory(dos.factory)
  invalidateUserCache()
  const testEnv = { ...env, ...envOverrides } as Env
  let csrf: string | null = null
  const token = async () => {
    if (csrf) return csrf
    const res = await testApp.request('/user/features', {}, testEnv)
    if (res.status !== 200) throw new Error(`auth failed: ${res.status}`)
    const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(testEnv.DEV_USER_EMAIL).first<{ id: string }>()
    csrf = await csrfTokenFor(testEnv, row!.id)
    return csrf
  }
  const req = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const init: RequestInit = { method, headers: { ...headers } }
    if (method !== 'GET' && method !== 'HEAD') (init.headers as any)['X-Csrf-Token'] = await token()
    if (body instanceof FormData) init.body = body
    else if (body !== undefined) {
      init.body = JSON.stringify(body)
      ;(init.headers as any)['Content-Type'] = 'application/json'
    }
    return testApp.request(path, init, testEnv)
  }
  const json = async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await req(method, path, body)
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`)
    return (await res.json()) as T
  }
  return { dos, env: testEnv, req, json, token }
}
