// Workers-runtime tests for encrypted backups: BackupDO (SQLite, alarms) + routes + D1 migrations + R2,
// GitHub mocked with the git-sync in-memory double (worker/test/gitsync/fake-github.ts). No network access.
// Run from the repo root: npx vitest run -c worker/test/backup/vitest.config.mts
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
          durableObjects: { BACKUP_DO: { className: 'BackupDO', useSQLite: true } },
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
            BACKUP_KEY_WRAP: 'test-backup-key-wrap-secret-0123',
          },
        },
      }),
    ],
    test: {
      name: 'backup',
      root: here('../../..'),
      include: ['worker/test/backup/**/*.test.ts'],
      exclude: ['worker/test/backup/**/*.node.test.ts'],
      setupFiles: [here('./setup.ts')],
      testTimeout: 60_000,
    },
  }
})
