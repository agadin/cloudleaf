/**
 * In-memory GitHub REST API double with real git object semantics: blob shas are git blob sha1s and tree
 * shas are computed exactly like git, so "skip unchanged trees" is exercised end to end.
 * Only the endpoints git-sync uses are implemented. No network access.
 */
import { gitBlobHash } from '../../src/lib/hash'
import { treeShas } from '../../src/gitsync/gittree'

type Flat = Map<string, string> // path -> blob sha
interface Commit { tree: string; parents: string[]; message: string; date: string }
interface Repo { fullName: string; defaultBranch: string; private: boolean; refs: Map<string, string>; canPush: boolean }
export interface Logged { method: string; path: string; body: any; status: number }
interface Failure { match: (method: string, path: string) => boolean; status: number; headers?: Record<string, string>; message: string; times: number }

const te = new TextEncoder()
const td = new TextDecoder()

async function sha1(s: string) {
  const d = await crypto.subtle.digest('SHA-1', te.encode(s))
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('')
}
function b64decode(s: string) {
  const b = atob(s)
  const out = new Uint8Array(b.length)
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i)
  return out
}
function b64encode(bytes: Uint8Array) {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}

export class FakeGitHub {
  login = 'octo'
  tokens = new Set<string>()
  blobs = new Map<string, Uint8Array>()
  trees = new Map<string, Flat>() // every (sub)tree sha -> flat recursive listing relative to it
  commits = new Map<string, Commit>()
  repos = new Map<string, Repo>()
  log: Logged[] = []
  failures: Failure[] = []
  /** recursive tree listings report truncated:true (forces the walker) */
  truncateRecursive = false
  canCreateRepos = true

  constructor(token: string) {
    this.tokens.add(token)
  }

  // ---------- helpers for tests ----------
  addRepo(fullName: string, opts: { empty?: boolean; defaultBranch?: string; files?: Record<string, string>; canPush?: boolean } = {}) {
    const repo: Repo = { fullName, defaultBranch: opts.defaultBranch ?? 'main', private: true, refs: new Map(), canPush: opts.canPush ?? true }
    this.repos.set(fullName.toLowerCase(), repo)
    if (!opts.empty) return this.commitFiles(fullName, repo.defaultBranch, opts.files ?? { 'README.md': `# ${fullName}\n` }, 'Initial commit')
    return Promise.resolve('')
  }

  /** Simulates someone pushing to GitHub directly. Files: path -> content | null (delete). */
  async commitFiles(fullName: string, branch: string, files: Record<string, string | null>, message: string): Promise<string> {
    const repo = this.repo(fullName)!
    const head = repo.refs.get(branch)
    const flat: Flat = new Map(head ? this.trees.get(this.commits.get(head)!.tree)! : [])
    for (const [p, c] of Object.entries(files)) {
      if (c === null) flat.delete(p)
      else flat.set(p, await this.putBlob(te.encode(c)))
    }
    const tree = await this.putTree(flat)
    const sha = await this.putCommit({ tree, parents: head ? [head] : [], message, date: new Date().toISOString() })
    repo.refs.set(branch, sha)
    return sha
  }

  /** path -> utf8 content at a branch head */
  files(fullName: string, branch = 'main'): Record<string, string> {
    const repo = this.repo(fullName)!
    const head = repo.refs.get(branch)
    if (!head) return {}
    const flat = this.trees.get(this.commits.get(head)!.tree)!
    return Object.fromEntries([...flat].sort().map(([p, s]) => [p, td.decode(this.blobs.get(s)!)]))
  }
  fileBytes(fullName: string, path: string, branch = 'main') {
    const repo = this.repo(fullName)!
    const flat = this.trees.get(this.commits.get(repo.refs.get(branch)!)!.tree)!
    return this.blobs.get(flat.get(path)!)!
  }
  head(fullName: string, branch = 'main') {
    return this.repo(fullName)?.refs.get(branch) ?? null
  }
  commit(sha: string) {
    return this.commits.get(sha)!
  }
  failNext(match: (method: string, path: string) => boolean, status: number, message: string, headers: Record<string, string> = {}, times = 1) {
    this.failures.push({ match, status, headers, message, times })
  }
  calls(method?: string, re?: RegExp) {
    return this.log.filter(l => (!method || l.method === method) && (!re || re.test(l.path)))
  }
  resetLog() {
    this.log = []
  }

  // ---------- object store ----------
  private repo(fullName: string) {
    return this.repos.get(fullName.toLowerCase())
  }
  private async putBlob(bytes: Uint8Array) {
    const sha = await gitBlobHash(bytes)
    this.blobs.set(sha, bytes)
    return sha
  }
  private async putTree(flat: Flat) {
    const shas = await treeShas(flat)
    for (const [dir, sha] of shas) {
      const prefix = dir ? dir + '/' : ''
      const sub: Flat = new Map()
      for (const [p, s] of flat) if (p.startsWith(prefix)) sub.set(p.slice(prefix.length), s)
      this.trees.set(sha, sub)
    }
    return shas.get('')!
  }
  private async putCommit(c: Commit) {
    const sha = await sha1(JSON.stringify(c) + Math.random())
    this.commits.set(sha, c)
    return sha
  }
  private isAncestor(anc: string, desc: string): boolean {
    const seen = new Set<string>()
    const stack = [desc]
    while (stack.length) {
      const s = stack.pop()!
      if (s === anc) return true
      if (seen.has(s)) continue
      seen.add(s)
      stack.push(...(this.commits.get(s)?.parents ?? []))
    }
    return false
  }

  // ---------- HTTP ----------
  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    const path = url.pathname + url.search
    const method = req.method
    const body = req.body ? await req.json().catch(() => null) : null
    const res = await this.handle(req, url, method, body)
    this.log.push({ method, path, body, status: res.status })
    return res
  }

  private json(status: number, data: unknown, headers: Record<string, string> = {}) {
    return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } })
  }

  private async handle(req: Request, url: URL, method: string, body: any): Promise<Response> {
    if (url.host !== 'api.github.com') return this.json(599, { message: 'unexpected host' })
    const auth = req.headers.get('authorization') ?? ''
    if (!this.tokens.has(auth.replace(/^Bearer /, ''))) return this.json(401, { message: 'Bad credentials' })
    if (!req.headers.get('user-agent')) return this.json(403, { message: 'User-Agent required' })
    const p = url.pathname
    const fi = this.failures.findIndex(f => f.match(method, p))
    if (fi >= 0) {
      const f = this.failures[fi]
      if (--f.times <= 0) this.failures.splice(fi, 1)
      return this.json(f.status, { message: f.message }, f.headers)
    }

    if (method === 'GET' && p === '/user') return this.json(200, { login: this.login }, { 'github-authentication-token-expiration': '2027-01-01 00:00:00 UTC' })
    if (method === 'GET' && p === '/user/orgs') return this.json(200, [])
    if (method === 'GET' && p === '/user/repos')
      return this.json(200, [...this.repos.values()].map(r => ({ name: r.fullName.split('/')[1], full_name: r.fullName, default_branch: r.defaultBranch, private: r.private })))
    if (method === 'POST' && p === '/user/repos') {
      if (!this.canCreateRepos) return this.json(403, { message: 'Resource not accessible by personal access token' })
      const full = `${this.login}/${body.name}`
      if (this.repo(full)) return this.json(422, { message: 'Repository creation failed.', errors: [{ message: 'name already exists on this account' }] })
      await this.addRepo(full, {})
      return this.json(201, { full_name: full, default_branch: 'main', private: body.private })
    }

    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(p)
    if (!m) return this.json(404, { message: 'Not Found' })
    const repo = this.repo(decodeURIComponent(m[1]))
    if (!repo) return this.json(404, { message: 'Not Found' })
    const rest = m[2] ?? ''
    const empty = repo.refs.size === 0

    if (method === 'GET' && rest === '')
      return this.json(200, { full_name: repo.fullName, default_branch: repo.defaultBranch, private: repo.private, permissions: { push: repo.canPush }, size: empty ? 0 : 10 })

    if (method === 'PUT' && rest === '/contents/README.md') {
      const branch = body.branch ?? repo.defaultBranch
      const sha = await this.commitFiles(repo.fullName, branch, { 'README.md': td.decode(b64decode(body.content)) }, body.message)
      return this.json(201, { commit: { sha } })
    }
    if (method === 'GET' && rest === '/commits') {
      const head = repo.refs.get(url.searchParams.get('sha') ?? repo.defaultBranch)
      if (!head) return this.json(empty ? 409 : 404, { message: empty ? 'Git Repository is empty.' : 'Not Found' })
      const out = []
      let s: string | undefined = head
      const n = Number(url.searchParams.get('per_page') ?? 30)
      while (s && out.length < n) {
        const c: Commit = this.commits.get(s)!
        out.push({ sha: s, commit: { message: c.message, author: { name: 'x', email: 'x@example.com', date: c.date } } })
        s = c.parents[0]
      }
      return this.json(200, out)
    }

    if (rest.startsWith('/git/') && empty && !(method === 'POST' && rest === '/git/refs'))
      return this.json(409, { message: 'Git Repository is empty.' })

    let g: RegExpExecArray | null
    if (method === 'GET' && (g = /^\/git\/ref\/heads\/(.+)$/.exec(rest))) {
      const sha = repo.refs.get(decodeURIComponent(g[1]))
      return sha ? this.json(200, { ref: `refs/heads/${g[1]}`, object: { sha, type: 'commit' } }) : this.json(404, { message: 'Not Found' })
    }
    if (method === 'GET' && (g = /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest))) {
      const c = this.commits.get(g[1])
      return c ? this.json(200, { sha: g[1], tree: { sha: c.tree }, parents: c.parents.map(sha => ({ sha })), message: c.message }) : this.json(404, { message: 'Not Found' })
    }
    if (method === 'GET' && (g = /^\/git\/trees\/([0-9a-f]{40})$/.exec(rest))) {
      const flat = this.trees.get(g[1])
      if (!flat) return this.json(404, { message: 'Not Found' })
      const recursive = url.searchParams.get('recursive') === '1'
      const entries: any[] = []
      const dirs = new Set<string>()
      for (const [path, sha] of flat) {
        const parts = path.split('/')
        if (!recursive && parts.length > 1) {
          dirs.add(parts[0])
          continue
        }
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
        entries.push({ path, mode: '100644', type: 'blob', sha, size: this.blobs.get(sha)?.length ?? 0 })
      }
      for (const d of dirs) {
        const sub: Flat = new Map([...flat].filter(([p]) => p.startsWith(d + '/')).map(([p, s]) => [p.slice(d.length + 1), s]))
        entries.push({ path: d, mode: '040000', type: 'tree', sha: (await treeShas(sub)).get('')! })
      }
      if (recursive && this.truncateRecursive) return this.json(200, { sha: g[1], tree: entries.slice(0, 1), truncated: true })
      return this.json(200, { sha: g[1], tree: entries, truncated: false })
    }
    if (method === 'POST' && rest === '/git/blobs') {
      if (body.encoding !== 'base64') return this.json(422, { message: 'bad encoding' })
      const sha = await this.putBlob(b64decode(body.content))
      return this.json(201, { sha })
    }
    if (method === 'POST' && rest === '/git/trees') {
      const flat: Flat = new Map(body.base_tree ? this.trees.get(body.base_tree) ?? [] : [])
      if (body.base_tree && !this.trees.has(body.base_tree)) return this.json(422, { message: 'base_tree not found' })
      for (const e of body.tree as any[]) {
        if ('content' in e) flat.set(e.path, await this.putBlob(te.encode(e.content)))
        else if (e.sha === null) {
          if (!flat.has(e.path)) return this.json(422, { message: `path ${e.path} not in tree` })
          flat.delete(e.path)
        } else {
          if (!this.blobs.has(e.sha)) return this.json(422, { message: `blob ${e.sha} missing` })
          flat.set(e.path, e.sha)
        }
      }
      return this.json(201, { sha: await this.putTree(flat) })
    }
    if (method === 'POST' && rest === '/git/commits') {
      if (!this.trees.has(body.tree)) return this.json(422, { message: 'tree missing' })
      for (const p of body.parents) if (!this.commits.has(p)) return this.json(422, { message: 'parent missing' })
      return this.json(201, { sha: await this.putCommit({ tree: body.tree, parents: body.parents, message: body.message, date: new Date().toISOString() }) })
    }
    if (method === 'PATCH' && (g = /^\/git\/refs\/heads\/(.+)$/.exec(rest))) {
      const b = decodeURIComponent(g[1])
      const cur = repo.refs.get(b)
      if (!cur) return this.json(422, { message: 'Reference does not exist' })
      if (!body.force && !this.isAncestor(cur, body.sha)) return this.json(422, { message: 'Update is not a fast forward' })
      repo.refs.set(b, body.sha)
      return this.json(200, { object: { sha: body.sha } })
    }
    if (method === 'POST' && rest === '/git/refs') {
      const b = String(body.ref).replace(/^refs\/heads\//, '')
      if (repo.refs.has(b)) return this.json(422, { message: 'Reference already exists' })
      repo.refs.set(b, body.sha)
      return this.json(201, { ref: body.ref, object: { sha: body.sha } })
    }
    return this.json(404, { message: `fake: unhandled ${method} ${rest}` })
  }
}

export { b64encode }
