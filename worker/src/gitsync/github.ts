/**
 * Minimal GitHub REST client for one-way push (fine-grained PAT).
 * Port of the calls used by upstream git-sync `GitHubApiClient.mjs`, on plain `fetch`.
 * The token is only ever placed in the Authorization header: never in errors or logs.
 */

export type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export type GitHubErrorKind = 'auth' | 'forbidden' | 'rate-limit' | 'not-found' | 'conflict' | 'empty-repo' | 'validation' | 'not-fast-forward' | 'network' | 'other'

export class GitHubError extends Error {
  constructor(
    public kind: GitHubErrorKind,
    public status: number,
    message: string,
    /** seconds to wait (rate-limit only) */
    public retryAfter?: number,
  ) {
    super(message)
    this.name = 'GitHubError'
  }
}

export interface RemoteTreeEntry {
  path: string
  mode: string
  type: 'blob' | 'tree' | 'commit'
  sha: string
  size?: number
}

export type NewTreeEntry =
  | { path: string; mode: '100644'; type: 'blob'; sha: string | null }
  | { path: string; mode: '100644'; type: 'blob'; content: string }

export interface RepoInfo {
  fullName: string
  defaultBranch: string
  private: boolean
  canPush: boolean | null
  empty: boolean
}

export interface ClientOptions {
  apiBase?: string
  fetch?: FetchFn
  /** Wait inline (ms) for rate limits up to this many seconds; longer waits throw `rate-limit`. Default 3. */
  inlineRetryMaxSeconds?: number
  /** Max inline retries for one request. Default 2. */
  maxInlineRetries?: number
  /** Called for every request (method, path): used for subrequest budgeting and tests. */
  onRequest?: (method: string, path: string, contentCreating: boolean) => void
  sleep?: (ms: number) => Promise<void>
}

const enc = (s: string) => s.split('/').map(encodeURIComponent).join('/')

/** Safe repo full name "owner/name". */
export function isValidRepoFullName(s: unknown): s is string {
  return typeof s === 'string' && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(s) && !s.endsWith('.git') && !/\/\.\.?$/.test(s)
}
export function isValidRepoName(s: unknown): s is string {
  return typeof s === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(s) && s !== '.' && s !== '..'
}
/** git check-ref-format subset. */
export function isValidBranchName(s: unknown): s is string {
  if (typeof s !== 'string' || !s || s.length > 200) return false
  if (/[\x00-\x20~^:?*[\\\x7f]/.test(s)) return false
  if (s.startsWith('/') || s.endsWith('/') || s.endsWith('.') || s.endsWith('.lock') || s.includes('..') || s.includes('//') || s.includes('@{') || s === '@') return false
  return !s.split('/').some(p => p.startsWith('.'))
}

export class GitHubClient {
  private apiBase: string
  private fetchFn: FetchFn
  private opts: ClientOptions
  /** Number of HTTP requests made by this client. */
  requests = 0
  /** Number of content-creating requests (POST/PATCH/PUT/DELETE). */
  writes = 0

  constructor(private token: string, opts: ClientOptions = {}) {
    this.apiBase = (opts.apiBase ?? 'https://api.github.com').replace(/\/+$/, '')
    this.fetchFn = opts.fetch ?? ((i, init) => fetch(i, init))
    this.opts = opts
  }

  // ---------- transport ----------
  async request<T = any>(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<{ status: number; data: T; headers: Headers }> {
    const contentCreating = method !== 'GET' && method !== 'HEAD'
    const maxRetries = this.opts.maxInlineRetries ?? 2
    const inlineMax = this.opts.inlineRetryMaxSeconds ?? 3
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
    for (let attempt = 0; ; attempt++) {
      this.requests++
      if (contentCreating) this.writes++
      this.opts.onRequest?.(method, path, contentCreating)
      let res: Response
      try {
        res = await this.fetchFn(`${this.apiBase}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'Cloudleaf-GitSync',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...extraHeaders,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        })
      } catch (e) {
        throw new GitHubError('network', 0, `GitHub request failed: ${(e as Error)?.message ?? 'network error'}`)
      }
      if (res.ok) {
        const text = res.status === 204 ? '' : await res.text()
        return { status: res.status, data: (text ? JSON.parse(text) : null) as T, headers: res.headers }
      }
      const err = await toError(res)
      if (err.kind === 'rate-limit' && attempt < maxRetries && (err.retryAfter ?? 60) <= inlineMax) {
        await sleep(Math.max(0, err.retryAfter ?? 1) * 1000)
        continue
      }
      throw err
    }
  }

  /**
   * Raw transport for encrypted backups (worker/src/backup): streaming request bodies
   * (90 MB blob uploads must not be buffered as JSON strings) and raw/streamed responses (blob downloads).
   * Same auth headers, request counting and error mapping as `request`; no inline rate-limit retry
   * (a streamed body cannot be replayed — callers reschedule instead).
   */
  async requestRaw(method: string, path: string, init: { body?: BodyInit | null; headers?: Record<string, string> } = {}): Promise<Response> {
    const contentCreating = method !== 'GET' && method !== 'HEAD'
    this.requests++
    if (contentCreating) this.writes++
    this.opts.onRequest?.(method, path, contentCreating)
    let res: Response
    try {
      res = await this.fetchFn(`${this.apiBase}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'Cloudleaf-GitSync',
          ...(init.headers ?? {}),
        },
        body: init.body ?? undefined,
      })
    } catch (e) {
      throw new GitHubError('network', 0, `GitHub request failed: ${(e as Error)?.message ?? 'network error'}`)
    }
    if (!res.ok) throw await toError(res)
    return res
  }

  // ---------- user / repos ----------
  async getUser(): Promise<{ login: string; tokenExpiresAt: number | null }> {
    const { data, headers } = await this.request<{ login: string }>('GET', '/user')
    const exp = headers.get('github-authentication-token-expiration')
    const t = exp ? Date.parse(exp.replace(' UTC', 'Z').replace(' ', 'T')) : NaN
    return { login: data.login, tokenExpiresAt: Number.isFinite(t) ? t : null }
  }

  async listOrgs(): Promise<string[]> {
    try {
      const { data } = await this.request<Array<{ login: string }>>('GET', '/user/orgs?per_page=100')
      return data.map(o => o.login)
    } catch (e) {
      if (e instanceof GitHubError && (e.kind === 'forbidden' || e.kind === 'not-found')) return []
      throw e
    }
  }

  async listRepos(): Promise<Array<{ name: string; fullName: string; defaultBranchName: string; private: boolean }>> {
    const { data } = await this.request<any[]>('GET', '/user/repos?per_page=100&sort=updated')
    return data.map(r => ({ name: r.name, fullName: r.full_name, defaultBranchName: r.default_branch, private: !!r.private }))
  }

  async getRepo(fullName: string): Promise<RepoInfo> {
    const { data } = await this.request<any>('GET', `/repos/${enc(fullName)}`)
    return {
      fullName: data.full_name,
      defaultBranch: data.default_branch ?? 'main',
      private: !!data.private,
      canPush: data.permissions ? !!data.permissions.push : null,
      empty: data.size === 0,
    }
  }

  async createRepo(opts: { name: string; description?: string; isPublic: boolean; org?: string }): Promise<RepoInfo> {
    const path = opts.org ? `/orgs/${encodeURIComponent(opts.org)}/repos` : '/user/repos'
    const { data } = await this.request<any>('POST', path, {
      name: opts.name,
      description: opts.description ?? '',
      private: !opts.isPublic,
      auto_init: true,
    })
    return { fullName: data.full_name, defaultBranch: data.default_branch ?? 'main', private: !!data.private, canPush: true, empty: false }
  }

  async listCommits(fullName: string, branch: string, perPage = 5) {
    const { data } = await this.request<any[]>('GET', `/repos/${enc(fullName)}/commits?sha=${encodeURIComponent(branch)}&per_page=${perPage}`)
    return data.map(c => ({
      sha: c.sha as string,
      message: String(c.commit?.message ?? '').split('\n')[0],
      author: { name: c.commit?.author?.name ?? '', email: c.commit?.author?.email ?? '', date: c.commit?.author?.date ?? '' },
    }))
  }

  // ---------- git data ----------
  /** Head commit of a branch; null if the branch does not exist. Throws `empty-repo` for a repo without commits. */
  async getBranchHead(fullName: string, branch: string): Promise<string | null> {
    try {
      const { data } = await this.request<any>('GET', `/repos/${enc(fullName)}/git/ref/heads/${enc(branch)}`)
      if (Array.isArray(data)) return null // prefix match, not an exact ref
      return data.object.sha
    } catch (e) {
      if (e instanceof GitHubError && e.kind === 'not-found') return null
      throw e
    }
  }

  async getCommitTree(fullName: string, commitSha: string): Promise<string> {
    const { data } = await this.request<any>('GET', `/repos/${enc(fullName)}/git/commits/${commitSha}`)
    return data.tree.sha
  }

  async getTree(fullName: string, treeSha: string, recursive: boolean): Promise<{ entries: RemoteTreeEntry[]; truncated: boolean }> {
    const { data } = await this.request<any>('GET', `/repos/${enc(fullName)}/git/trees/${treeSha}${recursive ? '?recursive=1' : ''}`)
    return { entries: data.tree as RemoteTreeEntry[], truncated: !!data.truncated }
  }

  /** All blobs below a tree (paths relative to it). Falls back to walking sub-trees when the recursive listing is truncated. */
  async listBlobs(fullName: string, treeSha: string): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    const { entries, truncated } = await this.getTree(fullName, treeSha, true)
    if (!truncated) {
      for (const e of entries) if (e.type === 'blob') out.set(e.path, e.sha)
      return out
    }
    const walk = async (sha: string, prefix: string) => {
      const { entries } = await this.getTree(fullName, sha, false)
      for (const e of entries) {
        if (e.type === 'blob') out.set(prefix + e.path, e.sha)
        else if (e.type === 'tree') await walk(e.sha, `${prefix}${e.path}/`)
      }
    }
    await walk(treeSha, '')
    return out
  }

  async createBlob(fullName: string, base64: string): Promise<string> {
    const { data } = await this.request<any>('POST', `/repos/${enc(fullName)}/git/blobs`, { content: base64, encoding: 'base64' })
    return data.sha
  }

  async createTree(fullName: string, tree: NewTreeEntry[], baseTree?: string | null): Promise<string> {
    const { data } = await this.request<any>('POST', `/repos/${enc(fullName)}/git/trees`, baseTree ? { base_tree: baseTree, tree } : { tree })
    return data.sha
  }

  async createCommit(fullName: string, message: string, tree: string, parents: string[]): Promise<string> {
    const { data } = await this.request<any>('POST', `/repos/${enc(fullName)}/git/commits`, { message, tree, parents })
    return data.sha
  }

  async updateBranch(fullName: string, branch: string, sha: string, force = false): Promise<void> {
    await this.request('PATCH', `/repos/${enc(fullName)}/git/refs/heads/${enc(branch)}`, { sha, force })
  }

  async createBranch(fullName: string, branch: string, sha: string): Promise<void> {
    await this.request('POST', `/repos/${enc(fullName)}/git/refs`, { ref: `refs/heads/${branch}`, sha })
  }

  /** Creates the first commit of an empty repository (git data API refuses to work on empty repos). */
  async initEmptyRepo(fullName: string, branch: string, readme: string): Promise<void> {
    await this.request('PUT', `/repos/${enc(fullName)}/contents/README.md`, {
      message: 'Initialise repository for Cloudleaf',
      content: base64FromBytes(new TextEncoder().encode(readme)),
      branch,
    })
  }
}

async function toError(res: Response): Promise<GitHubError> {
  let message = `GitHub API error ${res.status}`
  try {
    const body = (await res.json()) as { message?: string; errors?: Array<{ message?: string }> }
    if (body?.message) message = String(body.message).slice(0, 300)
    const detail = body?.errors?.map(e => e?.message).filter(Boolean).join('; ')
    if (detail) message += ` (${detail.slice(0, 200)})`
  } catch {
    /* non-JSON */
  }
  const s = res.status
  const retryAfterHdr = res.headers.get('retry-after')
  const remaining = res.headers.get('x-ratelimit-remaining')
  const reset = res.headers.get('x-ratelimit-reset')
  const isSecondary = /secondary rate limit|abuse/i.test(message)
  if (s === 429 || ((s === 403 || s === 429) && (retryAfterHdr != null || remaining === '0' || isSecondary))) {
    let retryAfter = retryAfterHdr != null ? Number(retryAfterHdr) : NaN
    if (!Number.isFinite(retryAfter) && remaining === '0' && reset) retryAfter = Math.max(1, Number(reset) - Math.floor(Date.now() / 1000))
    if (!Number.isFinite(retryAfter)) retryAfter = 60 // GitHub: wait at least a minute for secondary limits
    return new GitHubError('rate-limit', s, `GitHub rate limit reached: ${message}`, retryAfter)
  }
  if (s === 401) return new GitHubError('auth', s, 'GitHub rejected the token (expired or revoked?)')
  if (s === 403) return new GitHubError('forbidden', s, `GitHub refused the request: ${message}. Check the token's repository access and permissions.`)
  if (s === 404) return new GitHubError('not-found', s, message)
  if (s === 409) return /empty/i.test(message) ? new GitHubError('empty-repo', s, message) : new GitHubError('conflict', s, message)
  if (s === 422) return /fast.?forward/i.test(message) ? new GitHubError('not-fast-forward', s, message) : new GitHubError('validation', s, message)
  return new GitHubError('other', s, message)
}

/** Base64 without blowing the stack on large inputs. */
export function base64FromBytes(bytes: Uint8Array): string {
  const anyBytes = bytes as Uint8Array & { toBase64?: () => string }
  if (typeof anyBytes.toBase64 === 'function') return anyBytes.toBase64()
  let s = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  return btoa(s)
}
