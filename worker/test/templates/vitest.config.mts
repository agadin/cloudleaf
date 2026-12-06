// Workers-runtime tests for the template gallery (D1 with migrations applied, R2, mocked ProjectDO + compiler).
// Run from the repo root: npx vitest run -c worker/test/templates/vitest.config.mts
import { defineConfig } from 'vitest/config'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers'

const here = (p: string) => decodeURIComponent(new URL(p, import.meta.url).pathname)

export default defineConfig(async () => {
  const migrations = await readD1Migrations(here('../../migrations'))
  return {
    plugins: [
      cloudflareTest({
        miniflare: {
          compatibilityDate: '2026-08-01',
          compatibilityFlags: ['nodejs_compat'],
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
      name: 'templates',
      root: here('../../..'),
      include: ['worker/test/templates/**/*.test.ts'],
      setupFiles: [here('./setup.ts')],
      testTimeout: 30_000,
    },
  }
})
