// Workers-runtime tests for the folder-sync API (real ProjectDO + D1 + R2, api + sync apps).
// Run from the repo root: npx vitest run -c worker/test/sync/vitest.config.mts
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
          durableObjects: { PROJECT_DO: { className: 'ProjectDO', useSQLite: true } },
          r2Buckets: ['BLOBS'],
          d1Databases: ['DB'],
          bindings: {
            TEST_MIGRATIONS: migrations,
            ACCESS_AUD: '',
            ACCESS_TEAM_DOMAIN: '',
            DEV_USER_EMAIL: 'dev@example.com',
            SIGNING_KEY: 'test-signing-key',
            APP_ORIGIN: 'http://localhost',
          },
        },
      }),
    ],
    test: {
      name: 'sync',
      root: here('../../..'),
      include: ['worker/test/sync/**/*.test.ts'],
      setupFiles: [here('./setup.ts')],
      testTimeout: 30_000,
    },
  }
})
