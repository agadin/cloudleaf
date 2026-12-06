// Workers-runtime tests for project sharing in password mode (invites, members, live socket effects; real ProjectDO).
// Run from the repo root: npx vitest run -c worker/test/sharing/vitest.config.mts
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
            AUTH_MODE: 'password',
            ACCESS_AUD: '',
            ACCESS_TEAM_DOMAIN: '',
            DEV_USER_EMAIL: '',
            SIGNING_KEY: 'test-signing-key',
            SETUP_TOKEN: 'test-setup-token-0123456789',
            APP_ORIGIN: 'https://cl.example',
          },
        },
      }),
    ],
    test: {
      name: 'sharing',
      root: here('../../..'),
      include: ['worker/test/sharing/**/*.test.ts'],
      setupFiles: [here('./setup.ts')],
      testTimeout: 60_000,
    },
  }
})
