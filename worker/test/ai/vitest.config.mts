// Plain Node vitest config for the AI module (no workerd needed: env.AI and D1 are mocked).
// Run: npx vitest run --config worker/test/ai/vitest.config.mts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    root: new URL('../../..', import.meta.url).pathname,
    include: ['worker/test/ai/**/*.test.ts'],
    environment: 'node',
  },
})
