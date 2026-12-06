// Workers-runtime tests for git-sync: GitSyncDO (SQLite, alarms) + routes + D1 migrations + R2,
// with a stateful in-memory GitHub API double (fake-github.ts). No network access.
// Run from the repo root: npx vitest run -c worker/test/gitsync/vitest.config.mts
import { defineConfig } from 'vitest/config'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers'

const here = (p: string) => decodeURIComponent(new URL(p, import.meta.url).pathname)

export default defineConfig(async () => {
  const migrations = await readD1Migrations(here('../../migrations'))
  return {
    plugins: [
      cloudflareTest({
        main: here('./test-worker.ts'),
        miniflare: {
          compatibilityDate: '2026-08-22',
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: { GITSYNC_DO: { className: 'GitSyncDO', useSQLite: true } },
          r2Buckets: ['BLOBS'],
          d1Databases: ['DB'],
          bindings: {
            TEST_MIGRATIONS: migrations,
            ACCESS_AUD: '',
            ACCESS_TEAM_DOMAIN: '',
            DEV_USER_EMAIL: 'dev@example.com',
            SIGNING_KEY: 'test-signing-key',
            APP_ORIGIN: 'http://localhost',
            GITHUB_TOKEN_KEY: 'test-github-token-key-0123456789',
          },
        },
      }),
    ],
    test: {
      name: 'gitsync',
      root: here('../../..'),
      include: ['worker/test/gitsync/**/*.test.ts'],
      setupFiles: [here('./setup.ts')],
      testTimeout: 30_000,
    },
  }
})
