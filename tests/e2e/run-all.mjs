// Runs every scenario in sequence against BASE_URL (default http://localhost:8787); exit 1 if any step failed.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
const dir = path.dirname(new URL(import.meta.url).pathname)
const only = process.argv.slice(2)
const scenarios = ['s1-dashboard', 's2-editor', 's3-collab', 's4-review', 's5-history', 's6-compile', 's7-dropzone'].filter(s => !only.length || only.some(o => s.startsWith(o)))
let failed = 0
for (const s of scenarios) {
  console.log(`\n######## ${s}`)
  const r = spawnSync(process.execPath, [path.join(dir, `${s}.mjs`)], { stdio: 'inherit', env: process.env })
  if (r.status !== 0) failed++
}
console.log(`\n${scenarios.length - failed}/${scenarios.length} scenarios fully passed`)
process.exitCode = failed ? 1 : 0
