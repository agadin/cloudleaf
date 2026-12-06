// Workers-runtime tests for the realtime module (ProjectDO over real WebSockets).
// Run from the repo root: npx vitest run -c worker/test/project-do/vitest.config.mts
import { defineConfig } from 'vitest/config'
import { cloudflareTest } from '@cloudflare/vitest-pool-workers'

const here = (p: string) => decodeURIComponent(new URL(p, import.meta.url).pathname)

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: here('./test-worker.ts'),
      miniflare: {
        compatibilityDate: '2026-08-22',
        compatibilityFlags: ['nodejs_compat'],
        durableObjects: { PROJECT_DO: { className: 'ProjectDO', useSQLite: true } },
        r2Buckets: ['BLOBS'],
        d1Databases: ['DB'],
      },
    }),
  ],
  test: {
    name: 'project-do',
    root: here('../../..'),
    include: ['worker/test/project-do/**/*.test.ts'],
    exclude: ['worker/test/project-do/**/*.node.test.ts'],
    testTimeout: 30_000,
  },
})
