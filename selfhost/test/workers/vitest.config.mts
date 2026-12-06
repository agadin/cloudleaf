// Workers-runtime tests of the self-hosted entry (selfhost/entry.ts) wrapping the real Worker.
// Run from the repo root: npx vitest run -c selfhost/test/workers/vitest.config.mts
import { defineConfig } from 'vitest/config'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers'

const here = (p: string) => decodeURIComponent(new URL(p, import.meta.url).pathname)

export default defineConfig(async () => {
  const migrations = await readD1Migrations(here('../../../worker/migrations'))
  return {
    plugins: [
      cloudflareTest({
        main: here('../../entry.ts'),
        miniflare: {
          compatibilityDate: '2026-08-22',
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: {
            PROJECT_DO: { className: 'ProjectDO', useSQLite: true },
            COMPILER_DO: { className: 'CompilerDO', useSQLite: true },
            GITSYNC_DO: { className: 'GitSyncDO', useSQLite: true },
            BACKUP_DO: { className: 'BackupDO', useSQLite: true },
          },
          r2Buckets: ['BLOBS'],
          d1Databases: ['DB'],
          // no AI binding, as on a self-hosted server; values padded like the prebuilt config
          bindings: {
            TEST_MIGRATIONS: migrations,
            AUTH_MODE: 'password    ',
            ACCESS_AUD: '   ',
            ACCESS_TEAM_DOMAIN: '',
            DEV_USER_EMAIL: 'intruder@example.com', // must be ignored by the self-hosted entry
            SIGNING_KEY: 'test-signing-key   ',
            SETUP_TOKEN: 'test-setup-token-0123456789      ',
            APP_ORIGIN: 'https://cl.example     ',
            COMPILE_URL: 'http://compiler:8080',
            COMPILE_TOKEN: 'x'.repeat(40),
            INTERNAL_ORIGIN: 'http://cloudleaf:8080',
            AI_PROVIDER: 'none',
            TRUST_PROXY: '',
          },
        },
      }),
    ],
    test: {
      name: 'selfhost-workers',
      root: here('../../..'),
      include: ['selfhost/test/workers/**/*.test.ts'],
      setupFiles: [here('./setup.ts')],
      testTimeout: 60_000,
    },
  }
})
