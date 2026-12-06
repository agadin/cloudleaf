// Plain Node vitest config for the HTML shell renderers (worker/src/pages).
// Run from the repo root after `cd frontend && yarn build`:
//   npx vitest run --config worker/test/pages/vitest.config.mts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    root: decodeURIComponent(new URL('../../..', import.meta.url).pathname),
    include: ['worker/test/pages/**/*.test.ts'],
    environment: 'node',
  },
})
