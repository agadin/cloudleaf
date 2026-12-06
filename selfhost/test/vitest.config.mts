// Node-side tests of the self-hosting adapter (selfhost/lib.ts) and launcher (selfhost/scripts/start.mjs).
// Run from the repo root: npx vitest run -c selfhost/test/vitest.config.mts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'selfhost',
    root: decodeURIComponent(new URL('../..', import.meta.url).pathname),
    include: ['selfhost/test/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
  },
})
