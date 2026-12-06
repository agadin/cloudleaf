// Node-side test of the offline decryptor tools/clbak-decrypt.mjs against files produced by worker/src/backup/format.ts.
// Run from the repo root: npx vitest run -c worker/test/backup/vitest.node.config.mts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'backup-node',
    root: decodeURIComponent(new URL('../../..', import.meta.url).pathname),
    include: ['worker/test/backup/**/*.node.test.ts'],
    environment: 'node',
    testTimeout: 60_000,
  },
})
