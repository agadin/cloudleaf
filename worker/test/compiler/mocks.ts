import type { ContainerLike, KVStorage } from '../../src/compiler/core'

/** In-memory R2 subset: get (with range), head, put, delete. */
export class MemBucket {
  objects = new Map<string, { data: Uint8Array; contentType?: string }>()
  async put(key: string, value: ArrayBuffer | Uint8Array | string | ReadableStream, opts?: { httpMetadata?: { contentType?: string } }) {
    let data: Uint8Array
    if (typeof value === 'string') data = new TextEncoder().encode(value)
    else if (value instanceof ArrayBuffer) data = new Uint8Array(value)
    else if (value instanceof Uint8Array) data = value
    else data = new Uint8Array(await new Response(value).arrayBuffer())
    this.objects.set(key, { data, contentType: opts?.httpMetadata?.contentType })
    return this.meta(key)
  }
  private meta(key: string) {
    const o = this.objects.get(key)!
    return { key, size: o.data.byteLength, httpEtag: `"etag-${key.length}-${o.data.byteLength}"`, etag: 'x' }
  }
  async head(key: string) {
    return this.objects.has(key) ? this.meta(key) : null
  }
  async get(key: string, opts?: { range?: { offset: number; length: number } }) {
    const o = this.objects.get(key)
    if (!o) return null
    const slice = opts?.range ? o.data.slice(opts.range.offset, opts.range.offset + opts.range.length) : o.data
    return {
      ...this.meta(key),
      body: new Response(slice).body,
      arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      text: async () => new TextDecoder().decode(slice),
    }
  }
  async delete(key: string | string[]) {
    for (const k of Array.isArray(key) ? key : [key]) this.objects.delete(k)
  }
}

export class MemStorage implements KVStorage {
  m = new Map<string, unknown>()
  async get<T>(k: string) {
    return this.m.get(k) as T | undefined
  }
  async put<T>(k: string, v: T) {
    this.m.set(k, structuredClone(v))
  }
  async delete(k: string) {
    return this.m.delete(k)
  }
}

export type Handler = (req: Request) => Promise<Response> | Response

/** Fake ctx.container: becomes healthy after `bootPolls` /health probes; routes requests to `handler`. */
export class FakeContainer implements ContainerLike {
  running = false
  starts = 0
  startOpts: unknown[] = []
  healthPolls = 0
  idle: number | bigint | null = null
  requests: { method: string; path: string; body?: string }[] = []
  intercepts: string[] = []
  private exit: { resolve: () => void } | null = null
  constructor(
    public handler: Handler,
    public bootPolls = 2
  ) {}
  start(opts?: unknown) {
    this.running = true
    this.starts++
    this.startOpts.push(opts)
    this.healthPolls = 0
  }
  monitor() {
    return new Promise<void>(resolve => (this.exit = { resolve }))
  }
  /** Simulate the platform stopping the container after inactivity (disk wiped). */
  sleepNow() {
    this.running = false
    this.exit?.resolve()
  }
  async setInactivityTimeout(ms: number | bigint) {
    this.idle = ms
  }
  async interceptOutboundHttp(addr: string) {
    this.intercepts.push(addr)
  }
  getTcpPort(port: number) {
    if (port !== 8080) throw new Error('wrong port')
    return {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input as RequestInfo, init)
        const url = new URL(req.url)
        if (!this.running) throw new Error('container not running')
        if (url.pathname === '/health') {
          this.healthPolls++
          if (this.healthPolls <= this.bootPolls) throw new Error('connection refused')
          return new Response('CLSI is alive')
        }
        const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.clone().text()
        this.requests.push({ method: req.method, path: url.pathname + url.search, body })
        return this.handler(req)
      },
    }
  }
}
