/**
 * Git-sync HTTP API for the vendored `modules/git-sync` frontend (basePath `github-sync`), adapted to a
 * fine-grained PAT and one-way push. Upstream routes: modules/git-sync/common/app/src/GitSyncRouter.mjs.
 *
 *   OAuth routes            → redirect to the PAT form in Account settings
 *   POST /user/github-sync/token            store PAT (validated with GET /user, AES-GCM encrypted)
 *   GET  /user/github-sync/status|orgs|repos
 *   POST /user/github-sync/unlink           forget PAT
 *   GET|POST|DELETE /user/github-sync/backup, POST /user/github-sync/backup/push   all-projects backup repo
 *   GET  /project/:id/github-sync/state            need-export | clean (+ cloudleaf status)
 *   POST /project/:id/github-sync/export           link existing repo (repoFullName) or create one, then first push
 *   GET  /project/:id/github-sync/merge/overview   recent GitHub commits + push status
 *   POST /project/:id/github-sync/merge            "Push now"
 *   POST /project/:id/github-sync/settings         schedule (off/hourly/daily), branch
 *   DELETE /project/:id/github-sync                unlink
 */
import { Hono } from 'hono'
import type { AppEnv, Env } from '../contracts'
import type { C } from '../api/http'
import { requireProject } from '../api/http'
import { ApiError } from '../api/ops'
import { getUserRow } from '../api/db'
import { githubClient } from './config'
import { looksLikeGitHubToken, TokenKeyMissingError } from './crypto'
import { GitHubError, isValidBranchName, isValidRepoFullName, type GitHubClient } from './github'
import { gitsyncStub, type PushResult } from './index'
import {
  deleteBackup,
  deleteLink,
  deleteToken,
  getBackup,
  getLink,
  isSchedule,
  loadToken,
  saveToken,
  setLinkSchedule,
  tokenInfo,
  upsertBackup,
  upsertLink,
  type BackupRow,
  type LinkRow,
  type Schedule,
} from './store'

export const gitsyncApp = new Hono<AppEnv>()
const P = 'github-sync'

gitsyncApp.onError((err, c) => {
  if (err instanceof ApiError) return c.json((err.body ?? { message: err.message }) as any, err.status as any)
  if (err instanceof TokenKeyMissingError) return c.json({ message: 'Git sync is not configured on the server (GITHUB_TOKEN_KEY secret missing).' }, 500)
  if (err instanceof GitHubError) return c.json({ message: err.message }, err.kind === 'rate-limit' ? 429 : err.kind === 'auth' ? 401 : 502)
  console.error('gitsync error', c.req.method, c.req.path, (err as Error)?.message)
  return c.json({ message: 'internal error' }, 500)
})

const body = async (c: C): Promise<Record<string, any>> => {
  try {
    const b = await c.req.json()
    return b && typeof b === 'object' ? b : {}
  } catch {
    return {}
  }
}

async function clientFor(env: Env, userId: string): Promise<GitHubClient> {
  const token = await loadToken(env, userId)
  if (!token) throw new ApiError(401, { message: 'No GitHub token linked. Add a personal access token in Account settings.' })
  return githubClient(token)
}

const fail = (status: number, message: string, key?: string) => new ApiError(status, { message, ...(key ? { key } : {}) })

// ---------- token / account ----------

gitsyncApp.get(`/user/${P}/oauth2`, c => c.redirect('/user/settings#github-sync'))
gitsyncApp.get(`/user/${P}/oauth2/callback`, c => c.redirect('/user/settings#github-sync'))

gitsyncApp.get(`/user/${P}/status`, async c => {
  const token = await loadToken(c.env, c.var.user.id)
  if (!token) return c.json(false)
  try {
    await githubClient(token).getUser()
    return c.json(true)
  } catch (e) {
    if (e instanceof GitHubError && e.kind === 'auth') return c.json(false)
    throw e
  }
})

gitsyncApp.get(`/user/${P}/token`, async c => {
  const info = await tokenInfo(c.env, c.var.user.id)
  return c.json({ linked: !!info, login: info?.login ?? null, expiresAt: info?.expires_at ?? null, updatedAt: info?.updated_at ?? null })
})

gitsyncApp.post(`/user/${P}/token`, async c => {
  const { token } = await body(c)
  const t = typeof token === 'string' ? token.trim() : ''
  if (!looksLikeGitHubToken(t)) throw fail(400, 'That does not look like a GitHub personal access token (expected github_pat_… or ghp_…).')
  let user: { login: string; tokenExpiresAt: number | null }
  try {
    user = await githubClient(t).getUser()
  } catch (e) {
    if (e instanceof GitHubError && e.kind === 'auth') throw fail(400, 'GitHub rejected this token.')
    throw e
  }
  await saveToken(c.env, c.var.user.id, t, user.login, user.tokenExpiresAt)
  return c.json({ linked: true, login: user.login, expiresAt: user.tokenExpiresAt })
})

gitsyncApp.post(`/user/${P}/unlink`, async c => {
  await deleteToken(c.env, c.var.user.id)
  return c.json({})
})

gitsyncApp.get(`/user/${P}/orgs`, async c => {
  const gh = await clientFor(c.env, c.var.user.id)
  const [user, orgs] = await Promise.all([gh.getUser(), gh.listOrgs()])
  return c.json({ user: user.login, orgs })
})

gitsyncApp.get(`/user/${P}/repos`, async c => {
  const gh = await clientFor(c.env, c.var.user.id)
  return c.json({ repos: await gh.listRepos() })
})

gitsyncApp.post(`/project/new/${P}`, c => c.json({ message: 'Import from GitHub is not supported: Cloudleaf only pushes to GitHub.' }, 501))

// ---------- shared: resolve or create a repo ----------

async function resolveRepo(gh: GitHubClient, b: Record<string, any>): Promise<{ repo: string; branch: string }> {
  const branchIn = typeof b.branchName === 'string' && b.branchName.trim() ? b.branchName.trim() : typeof b.branch === 'string' && b.branch.trim() ? b.branch.trim() : null
  if (branchIn && !isValidBranchName(branchIn)) throw fail(400, 'Invalid branch name.')
  const wantsLink = b.mode === 'link' || (b.mode !== 'create' && typeof b.repoFullName === 'string' && b.repoFullName.trim())
  if (wantsLink) {
    const full = String(b.repoFullName ?? '').trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '')
    if (!isValidRepoFullName(full)) throw fail(400, 'Enter the repository as owner/name.')
    try {
      const info = await gh.getRepo(full)
      if (info.canPush === false) throw fail(422, `The token has no push access to ${full}.`)
      return { repo: info.fullName, branch: branchIn ?? info.defaultBranch }
    } catch (e) {
      if (e instanceof GitHubError && (e.kind === 'not-found' || e.kind === 'forbidden'))
        throw fail(422, `Repository ${full} was not found or the token cannot access it. Add it to the token's repository access (Contents: read and write).`)
      throw e
    }
  }
  const name = String(b.name ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100)
  if (!name || name === '.' || name === '..') throw fail(400, 'Invalid repository name.')
  const org = typeof b.org === 'string' && b.org.trim() ? b.org.trim() : undefined
  try {
    const info = await gh.createRepo({ name, description: typeof b.description === 'string' ? b.description.slice(0, 350) : '', isPublic: !!b.isPublic, org })
    return { repo: info.fullName, branch: branchIn ?? info.defaultBranch }
  } catch (e) {
    if (e instanceof GitHubError && (e.kind === 'forbidden' || e.kind === 'not-found'))
      throw fail(422, 'This token cannot create repositories. Create the repository on GitHub and link it instead (or grant the token "Administration: Read and write").')
    if (e instanceof GitHubError && e.kind === 'validation') throw fail(422, `GitHub refused to create the repository: ${e.message}`)
    throw e
  }
}

const parseSchedule = (v: unknown, fallback: Schedule): Schedule => {
  if (v === undefined || v === null || v === '') return fallback
  if (!isSchedule(v)) throw fail(400, 'Schedule must be off, hourly or daily.')
  return v
}

const parseProgress = (s: string | null) => {
  try {
    return s ? JSON.parse(s) : null
  } catch {
    return null
  }
}

function linkStatus(l: LinkRow) {
  return {
    repoFullName: l.repo_full_name,
    branch: l.branch,
    schedule: l.schedule,
    nextRunAt: l.next_run_at,
    status: l.status,
    lastError: l.last_error,
    lastCommitSha: l.last_commit_sha,
    lastPushedAt: l.last_pushed_at,
    lastAttemptAt: l.last_attempt_at,
    progress: parseProgress(l.progress_json),
  }
}

function backupStatus(b: BackupRow | null) {
  if (!b) return { configured: false }
  return {
    configured: true,
    repoFullName: b.repo_full_name,
    branch: b.branch,
    schedule: b.schedule,
    nextRunAt: b.next_run_at,
    status: b.status,
    lastError: b.last_error,
    lastCommitSha: b.last_commit_sha,
    lastPushedAt: b.last_pushed_at,
    lastAttemptAt: b.last_attempt_at,
    progress: parseProgress(b.progress_json),
  }
}

// ---------- backup repo ----------

gitsyncApp.get(`/user/${P}/backup`, async c => c.json(backupStatus(await getBackup(c.env, c.var.user.id))))

gitsyncApp.post(`/user/${P}/backup`, async c => {
  const userId = c.var.user.id
  const b = await body(c)
  const existing = await getBackup(c.env, userId)
  const schedule = parseSchedule(b.schedule, existing?.schedule ?? 'daily')
  let repo = existing?.repo_full_name
  let branch = existing?.branch
  if (b.repoFullName || b.mode === 'create' || b.name) {
    const r = await resolveRepo(await clientFor(c.env, userId), b)
    repo = r.repo
    branch = r.branch
  } else if (b.branch) {
    if (!isValidBranchName(b.branch)) throw fail(400, 'Invalid branch name.')
    branch = b.branch
  }
  if (!repo || !branch) throw fail(400, 'Choose a repository for the backup.')
  await upsertBackup(c.env, { userId, repo, branch, schedule })
  await gitsyncStub(c.env, userId).reschedule(userId)
  return c.json(backupStatus(await getBackup(c.env, userId)))
})

gitsyncApp.post(`/user/${P}/backup/push`, async c => {
  const userId = c.var.user.id
  if (!(await getBackup(c.env, userId))) throw fail(404, 'No backup repository is configured.')
  const { message } = await body(c)
  const r = await gitsyncStub(c.env, userId).pushBackup(userId, { message: typeof message === 'string' ? message : undefined, trigger: 'manual' })
  const status = backupStatus(await getBackup(c.env, userId))
  if (r.status === 'error') return c.json({ ...status, message: r.message, result: r }, 422)
  return c.json({ ...status, result: r })
})

gitsyncApp.delete(`/user/${P}/backup`, async c => {
  const userId = c.var.user.id
  await deleteBackup(c.env, userId)
  await gitsyncStub(c.env, userId).forget(userId, null)
  return c.json({ configured: false })
})

// ---------- project ----------

const pid = '/project/:id{[0-9a-f]{24}}'

gitsyncApp.get(`${pid}/${P}/state`, async c => {
  const { project, level } = await requireProject(c, c.req.param('id'), 'write')
  const link = await getLink(c.env, project.id)
  if (!link) {
    if (level === 'owner') return c.json({ mergeStatus: 'need-export', ownerEmail: null })
    const owner = await getUserRow(c.env.DB, project.owner_id)
    return c.json({ mergeStatus: 'need-export', ownerEmail: owner?.email ?? '?' })
  }
  return c.json({ mergeStatus: 'clean', repoFullName: link.repo_full_name, defaultBranchName: link.branch, unmergedBranchName: null, cloudleaf: linkStatus(link) })
})

gitsyncApp.post(`${pid}/${P}/export`, async c => {
  const { project } = await requireProject(c, c.req.param('id'), 'owner')
  const userId = c.var.user.id
  const b = await body(c)
  const schedule = parseSchedule(b.schedule, 'off')
  const { repo, branch } = await resolveRepo(await clientFor(c.env, userId), b)
  await upsertLink(c.env, { projectId: project.id, userId, repo, branch, schedule })
  const stub = gitsyncStub(c.env, userId)
  await stub.forget(userId, project.id)
  const result: PushResult = await stub.pushProject(userId, project.id, { trigger: 'link', message: 'Initial import from Cloudleaf' })
  return c.json({ repoFullName: repo, defaultBranchName: branch, result })
})

gitsyncApp.get(`${pid}/${P}/merge/overview`, async c => {
  const { project } = await requireProject(c, c.req.param('id'), 'write')
  const link = await getLink(c.env, project.id)
  if (!link) throw fail(404, 'Project is not linked to GitHub.')
  let commits: Awaited<ReturnType<GitHubClient['listCommits']>> = []
  let remoteError: string | null = null
  if (link.user_id === c.var.user.id) {
    try {
      commits = await (await clientFor(c.env, link.user_id)).listCommits(link.repo_full_name, link.branch, 5)
    } catch (e) {
      if (e instanceof GitHubError && e.kind === 'auth') throw fail(401, 'GitHub rejected the access token.')
      if (e instanceof ApiError) throw e
      // empty repo / missing branch / rate limit: still show the push panel
      remoteError = e instanceof GitHubError && (e.kind === 'not-found' || e.kind === 'empty-repo') ? null : (e as Error).message
    }
  }
  return c.json({ commits, diverged: false, isProjectUpdated: true, cloudleaf: { ...linkStatus(link), remoteError } })
})

gitsyncApp.post(`${pid}/${P}/merge`, async c => {
  const { project } = await requireProject(c, c.req.param('id'), 'owner')
  const link = await getLink(c.env, project.id)
  if (!link) throw fail(404, 'Project is not linked to GitHub.')
  const { message } = await body(c)
  const r = await gitsyncStub(c.env, link.user_id).pushProject(link.user_id, project.id, { message: typeof message === 'string' ? message : undefined, trigger: 'manual' })
  if (r.status === 'error') throw fail(422, r.message ?? 'Push failed.')
  const fresh = (await getLink(c.env, project.id)) ?? link
  return c.json({ mergeStatus: 'clean', repoFullName: fresh.repo_full_name, defaultBranchName: fresh.branch, unmergedBranchName: null, cloudleaf: { ...linkStatus(fresh), result: r } })
})

gitsyncApp.post(`${pid}/${P}/settings`, async c => {
  const { project } = await requireProject(c, c.req.param('id'), 'owner')
  const link = await getLink(c.env, project.id)
  if (!link) throw fail(404, 'Project is not linked to GitHub.')
  const b = await body(c)
  const schedule = parseSchedule(b.schedule, link.schedule)
  if (b.branch !== undefined && b.branch !== link.branch) {
    if (!isValidBranchName(b.branch)) throw fail(400, 'Invalid branch name.')
    await upsertLink(c.env, { projectId: project.id, userId: link.user_id, repo: link.repo_full_name, branch: b.branch, schedule })
    await gitsyncStub(c.env, link.user_id).forget(link.user_id, project.id)
  } else if (schedule !== link.schedule) {
    await setLinkSchedule(c.env, project.id, schedule)
  }
  await gitsyncStub(c.env, link.user_id).reschedule(link.user_id)
  return c.json(linkStatus((await getLink(c.env, project.id))!))
})

gitsyncApp.delete(`${pid}/${P}`, async c => {
  const { project } = await requireProject(c, c.req.param('id'), 'owner')
  const link = await getLink(c.env, project.id)
  if (link) {
    await deleteLink(c.env, project.id)
    await gitsyncStub(c.env, link.user_id).forget(link.user_id, project.id)
  }
  return c.json({})
})
