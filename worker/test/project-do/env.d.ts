/// <reference types="@cloudflare/vitest-pool-workers/types" />
declare namespace Cloudflare {
  type CloudleafRealtimeTestEnv = import('../../src/contracts').Env
  interface Env extends CloudleafRealtimeTestEnv {}
}
