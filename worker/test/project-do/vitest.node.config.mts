// Node-side differential test against upstream's CommonJS sharejs text type.
// Run from the repo root: npx vitest run -c worker/test/project-do/vitest.node.config.mts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'project-do-node',
    root: decodeURIComponent(new URL('../../..', import.meta.url).pathname),
    include: ['worker/test/project-do/**/*.node.test.ts'],
    environment: 'node',
  },
})
