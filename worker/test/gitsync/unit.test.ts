import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { decryptToken, encryptToken, looksLikeGitHubToken, TokenKeyMissingError } from '../../src/gitsync/crypto'
import { EMPTY_TREE_SHA, treeSha } from '../../src/gitsync/gittree'
import { GitHubClient, GitHubError, isValidBranchName, isValidRepoFullName } from '../../src/gitsync/github'
import { assignSlugs, slugify } from '../../src/gitsync/snapshot'
import { loadToken, saveToken } from '../../src/gitsync/store'
import { TOKEN, testEnv } from './helpers'

describe('token encryption', () => {
  const key = 'test-github-token-key-0123456789'

  it('roundtrips and never contains the plaintext', async () => {
    const enc = await encryptToken(key, 'user1', TOKEN)
    expect(enc).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect(enc).not.toContain(TOKEN)
    expect(enc).not.toContain(TOKEN.slice(11, 30))
    expect(await decryptToken(key, 'user1', enc)).toBe(TOKEN)
    // random IV: two encryptions differ
    expect(await encryptToken(key, 'user1', TOKEN)).not.toBe(enc)
  })

  it('is bound to the user id and the key', async () => {
    const enc = await encryptToken(key, 'user1', TOKEN)
    await expect(decryptToken(key, 'user2', enc)).rejects.toThrow()
    await expect(decryptToken('another-key-0123456789abcdef', 'user1', enc)).rejects.toThrow()
    const tampered = enc.slice(0, -2) + (enc.endsWith('A') ? 'BB' : 'AA')
    await expect(decryptToken(key, 'user1', tampered)).rejects.toThrow()
  })

  it('refuses to work without GITHUB_TOKEN_KEY', async () => {
    await expect(encryptToken(undefined, 'u', TOKEN)).rejects.toBeInstanceOf(TokenKeyMissingError)
    await expect(encryptToken('short', 'u', TOKEN)).rejects.toBeInstanceOf(TokenKeyMissingError)
  })

  it('stores only ciphertext in D1', async () => {
    await saveToken(testEnv, 'enc-user', TOKEN, 'octo', null)
    const row = await env.DB.prepare('SELECT * FROM gitsync_tokens WHERE user_id = ?').bind('enc-user').first<Record<string, unknown>>()
    expect(JSON.stringify(row)).not.toContain(TOKEN)
    expect(await loadToken(testEnv, 'enc-user')).toBe(TOKEN)
  })

  it('validates token shape', () => {
    expect(looksLikeGitHubToken(TOKEN)).toBe(true)
    expect(looksLikeGitHubToken('ghp_' + 'a'.repeat(36))).toBe(true)
    expect(looksLikeGitHubToken('hello')).toBe(false)
    expect(looksLikeGitHubToken('github_pat_x y')).toBe(false)
  })
})

describe('git tree hashing', () => {
  it('matches `git write-tree` (incl. dir/file sort order)', async () => {
    // reference computed with git 2.x: files hello.txt="hello\n", a/b/c.tex="x", a-b.txt="y", a.txt="z"
    const sha = await treeSha([
      ['hello.txt', 'ce013625030ba8dba906f756967f9e9ca394464a'],
      ['a/b/c.tex', 'c1b0730e0133447badcfd47fd144e254807b06e1'],
      ['a-b.txt', 'e25f1814e51579d5f55c0f1fe0135ddb28a47f4a'],
      ['a.txt', 'fa7af8bf5fdd704f73beb3adc5612682a98e1af5'],
    ])
    expect(sha).toBe('25fadd05cdf9f65e68818a314025f6e14e1a8cd6')
    expect(await treeSha([])).toBe(EMPTY_TREE_SHA)
  })
})

describe('names', () => {
  it('validates repos and branches', () => {
    expect(isValidRepoFullName('octo/my-thesis.tex')).toBe(true)
    expect(isValidRepoFullName('octo/../x')).toBe(false)
    expect(isValidRepoFullName('octo')).toBe(false)
    expect(isValidBranchName('main')).toBe(true)
    expect(isValidBranchName('feature/x')).toBe(true)
    expect(isValidBranchName('a..b')).toBe(false)
    expect(isValidBranchName('x.lock')).toBe(false)
    expect(isValidBranchName('has space')).toBe(false)
  })
  it('slugs projects uniquely and stably', () => {
    expect(slugify('Mein Bericht (Ü2)')).toBe('mein-bericht-u2')
    expect(slugify('***')).toBe('project')
    const s = assignSlugs([
      { id: 'bbbbbbbbbbbbbbbbbb222222', name: 'Thesis', created: 2 },
      { id: 'aaaaaaaaaaaaaaaaaa111111', name: 'Thesis', created: 1 },
    ])
    expect(s.get('aaaaaaaaaaaaaaaaaa111111')).toBe('thesis')
    expect(s.get('bbbbbbbbbbbbbbbbbb222222')).toBe('thesis-222222')
  })
})

describe('GitHub client rate limits', () => {
  const mk = (responses: Response[], sleeps: number[]) =>
    new GitHubClient(TOKEN, {
      fetch: async () => responses.shift()!,
      sleep: async ms => void sleeps.push(ms),
    })

  it('retries inline on a short secondary rate limit (Retry-After)', async () => {
    const sleeps: number[] = []
    const gh = mk(
      [
        new Response(JSON.stringify({ message: 'You have exceeded a secondary rate limit' }), { status: 403, headers: { 'retry-after': '2' } }),
        new Response(JSON.stringify({ sha: 'abc' }), { status: 201 }),
      ],
      sleeps,
    )
    expect(await gh.createBlob('o/r', 'eA==')).toBe('abc')
    expect(sleeps).toEqual([2000])
    expect(gh.requests).toBe(2)
  })

  it('throws rate-limit with retryAfter for long waits (primary limit via reset header)', async () => {
    const reset = Math.floor(Date.now() / 1000) + 900
    const gh = mk([new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } })], [])
    const err = await gh.getUser().catch(e => e)
    expect(err).toBeInstanceOf(GitHubError)
    expect(err.kind).toBe('rate-limit')
    expect(err.retryAfter).toBeGreaterThan(800)
  })

  it('maps auth and permission errors without leaking the token', async () => {
    const gh = mk([new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 })], [])
    const err = await gh.getUser().catch(e => e)
    expect(err.kind).toBe('auth')
    expect(String(err.message)).not.toContain(TOKEN)
  })
})
