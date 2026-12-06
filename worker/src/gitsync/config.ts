/** Runtime knobs + test hooks for git-sync (tests run the DO in the same isolate and swap these). */
import { GitHubClient, type FetchFn } from './github'
import { Budget, DEFAULT_LIMITS, type Limits } from './push'

interface Hooks {
  fetch?: FetchFn
  apiBase?: string
  limits: Limits
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

const hooks: Hooks = { limits: DEFAULT_LIMITS }

/** Test hook: route GitHub calls to a mock, shrink limits, fake the clock. Call with no args to reset. */
export function setGitSyncHooks(h: Partial<Omit<Hooks, 'limits'>> & { limits?: Partial<Limits> } = {}) {
  hooks.fetch = h.fetch
  hooks.apiBase = h.apiBase
  hooks.sleep = h.sleep
  hooks.now = h.now
  hooks.limits = { ...DEFAULT_LIMITS, ...(h.limits ?? {}) }
}

export const limits = () => hooks.limits
export const now = () => (hooks.now ? hooks.now() : Date.now())

export function githubClient(token: string, budget?: Budget): GitHubClient {
  return new GitHubClient(token, { fetch: hooks.fetch, apiBase: hooks.apiBase, sleep: hooks.sleep, onRequest: budget?.count })
}
