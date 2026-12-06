// Launcher (selfhost/scripts/start.mjs): settings validation, secret generation, template filling and
// idempotent D1 migrations.
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError, fillTemplate, loadStoredSecrets, migrate, resolveSettings } from '../scripts/start.mjs'

const kit = { defaults: { AUTH_MODE: 'password', COMPILER_IDLE_MS: '300000', SOURCE_URL: 'https://src.example', AI_MODEL_SMART: 's', AI_MODEL_INLINE: 'i' } }
const TOKEN = 'a'.repeat(64)
const base = { PUBLIC_URL: 'https://latex.example.com/', COMPILE_TOKEN: TOKEN, SETUP_TOKEN: 'setup-token-0123456789' }

describe('resolveSettings', () => {
  it('maps the environment onto the Worker vars with defaults', () => {
    const { vars, warnings } = resolveSettings(base, kit, { SIGNING_KEY: 'stored' })
    expect(vars.APP_ORIGIN).toBe('https://latex.example.com')
    expect(vars.AUTH_MODE).toBe('password')
    expect(vars.COMPILE_URL).toBe('http://compiler:8080')
    expect(vars.INTERNAL_ORIGIN).toBe('http://cloudleaf:8080')
    expect(vars.AI_PROVIDER).toBe('none')
    expect(vars.SIGNING_KEY).toBe('stored')
    expect(vars.TRUST_PROXY).toBe('')
    expect(vars.SOURCE_URL).toBe('https://src.example')
    expect(warnings).toEqual([])
    expect(resolveSettings({ ...base, SIGNING_KEY: 'env', TRUST_PROXY: '1', AI_PROVIDER: 'OpenAI' }, kit, { SIGNING_KEY: 'stored' }).vars).toMatchObject({ SIGNING_KEY: 'env', TRUST_PROXY: '1', AI_PROVIDER: 'openai' })
  })
  it('refuses missing or unsafe required settings', () => {
    expect(() => resolveSettings({ ...base, PUBLIC_URL: '' }, kit)).toThrow(ConfigError)
    expect(() => resolveSettings({ ...base, PUBLIC_URL: 'https://x.example/cloudleaf' }, kit)).toThrow(/path/)
    expect(() => resolveSettings({ ...base, PUBLIC_URL: 'ftp://x' }, kit)).toThrow(ConfigError)
    expect(() => resolveSettings({ ...base, COMPILE_TOKEN: 'short' }, kit)).toThrow(/COMPILE_TOKEN/)
    expect(() => resolveSettings({ ...base, COMPILE_TOKEN: 'a'.repeat(40) + '"' }, kit)).toThrow(/COMPILE_TOKEN/)
    expect(() => resolveSettings({ ...base, AUTH_MODE: 'open' }, kit)).toThrow(/AUTH_MODE/)
    expect(() => resolveSettings({ ...base, SOURCE_URL: 'a\nb' }, kit)).toThrow(/control/)
  })
  it('warns about settings that would lock people out', () => {
    expect(resolveSettings({ ...base, SETUP_TOKEN: '' }, kit).warnings.join()).toMatch(/SETUP_TOKEN/)
    expect(resolveSettings({ ...base, PUBLIC_URL: 'http://nas.local:8080' }, kit).warnings.join()).toMatch(/INSECURE_HTTP_COOKIES/)
    expect(resolveSettings({ ...base, PUBLIC_URL: 'http://nas.local:8080', INSECURE_HTTP_COOKIES: '1' }, kit).warnings).toEqual([])
    expect(resolveSettings({ ...base, PUBLIC_URL: 'http://localhost:8080' }, kit).warnings).toEqual([])
  })
})

describe('loadStoredSecrets', () => {
  it('generates the long-lived keys once (0600) and keeps them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clself-test-'))
    const file = join(dir, 'secrets.json')
    const a = loadStoredSecrets(file, { GITHUB_TOKEN_KEY: 'from-env' })
    expect(Object.keys(a).sort()).toEqual(['AI_KEY_SECRET', 'BACKUP_KEY_WRAP', 'SIGNING_KEY'])
    expect(a.SIGNING_KEY).toMatch(/^[0-9a-f]{64}$/)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(loadStoredSecrets(file, { GITHUB_TOKEN_KEY: 'from-env' })).toEqual(a)
  })
})

describe('fillTemplate', () => {
  it('replaces fixed-width placeholders with space-padded values, keeping the length', () => {
    const ph = (n: string) => `@@${n}@@`.padEnd(20, '~')
    const k = { varLen: 20, placeholders: { A: ph('A'), B: ph('B') } }
    const tmpl = Buffer.from(`x${ph('A')}y${ph('B')}z${ph('A')}`, 'latin1')
    const out = fillTemplate(tmpl, k, { A: 'hello', B: 'ü' })
    expect(out.length).toBe(tmpl.length)
    expect(out.toString('utf8')).toBe(`x${'hello'.padEnd(20)}y${'ü' + ' '.repeat(18)}z${'hello'.padEnd(20)}`)
    expect(() => fillTemplate(tmpl, k, { A: 'x'.repeat(21) })).toThrow(/longer/)
  })
})

describe('migrate', () => {
  it('copies the seed on first start, then applies only new migrations', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const root = mkdtempSync(join(tmpdir(), 'clself-mig-'))
    const kitDir = join(root, 'kit')
    mkdirSync(join(kitDir, 'migrations'), { recursive: true })
    mkdirSync(join(kitDir, 'seed'))
    const seed = new DatabaseSync(join(kitDir, 'seed/d1.sqlite'))
    seed.exec('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL); CREATE TABLE t(a); INSERT INTO d1_migrations(name) VALUES (\'0001_a.sql\')')
    seed.close()
    writeFileSync(join(kitDir, 'migrations/0001_a.sql'), 'CREATE TABLE t(a);')
    const k = { d1: { file: 'v3/d1/db.sqlite', seed: 'seed/d1.sqlite', migrations: ['0001_a.sql'] } }
    const data = join(root, 'data')
    expect(await migrate(kitDir, k, data)).toBe(0)
    writeFileSync(join(kitDir, 'migrations/0002_b.sql'), 'CREATE TABLE u(b); INSERT INTO u VALUES (1);')
    expect(await migrate(kitDir, k, data)).toBe(1)
    expect(await migrate(kitDir, k, data)).toBe(0)
    writeFileSync(join(kitDir, 'migrations/0003_bad.sql'), 'CREATE TABLE v(c); SELECT nope FROM missing;')
    await expect(migrate(kitDir, k, data)).rejects.toThrow(/0003_bad/)
    const db = new DatabaseSync(join(data, 'v3/d1/db.sqlite'))
    expect(db.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map((r: any) => r.name)).toEqual(['0001_a.sql', '0002_b.sql'])
    // the failed migration was rolled back as a whole
    expect(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'v'").get()).toEqual({ n: 0 })
    db.close()
    expect(readFileSync(join(kitDir, 'migrations/0002_b.sql'), 'utf8')).toContain('u(b)')
  })
})
