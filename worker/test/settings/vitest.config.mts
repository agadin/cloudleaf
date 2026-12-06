// Workers-runtime tests for the /settings view backend (worker/src/api/routes/cloudleaf-settings.ts)
// and its seams (compile prefs, new-project compiler, editor metas). Run from the repo root:
//   npx vitest run -c worker/test/settings/vitest.config.mts
import { defineConfig } from 'vitest/config'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers'

const here = (p: string) => decodeURIComponent(new URL(p, import.meta.url).pathname)

export default defineConfig(async () => {
  const migrations = await readD1Migrations(here('../../migrations'))
  return {
    plugins: [
      cloudflareTest({
        miniflare: {
          compatibilityDate: '2026-08-22',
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
            COMPILER_IDLE_MS: '300000',
            AI_GATEWAY_ID: '',
            AI_MODEL_INLINE: '@cf/test/inline',
            AI_MODEL_SMART: '@cf/test/smart',
          },
        },
      }),
    ],
    test: {
      name: 'settings',
      root: here('../../..'),
      include: ['worker/test/settings/**/*.test.ts'],
      setupFiles: [here('./setup.ts')],
      testTimeout: 30_000,
    },
  }
})
