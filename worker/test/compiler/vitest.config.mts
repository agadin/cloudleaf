// Plain-Node vitest config for the compiler module (container, R2 and DO storage are mocked;
// no workerd needed). Run: npx vitest run --config worker/test/compiler/vitest.config.mts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: { 'cloudflare:workers': decodeURIComponent(new URL('./cloudflare-workers-stub.ts', import.meta.url).pathname) },
  },
  test: {
    root: decodeURIComponent(new URL('../../..', import.meta.url).pathname),
    include: ['worker/test/compiler/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['worker/test/compiler/setup.ts'],
  },
})
