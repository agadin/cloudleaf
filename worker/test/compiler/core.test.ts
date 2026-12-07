import { describe, expect, it } from 'vitest'
import { CompilerCore, ContainerUnavailableError } from '../../src/compiler/core'
import type { ClsiCompileRequest } from '../../src/compiler/clsi'
import { R2Keys } from '../../src/contracts'
import { FakeContainer, MemBucket, MemStorage, type Handler } from './mocks'

const PID = '0123456789abcdef01234567'
const BUILD1 = '18c3f2a1b2c-0123456789abcdef'
const BUILD2 = '18c3f2a1b2d-0123456789abcdef'

function request(syncState = 'state-1'): ClsiCompileRequest {
  return {
    compile: {
      rootResourcePath: 'main.tex',
      options: { compiler: 'pdflatex', timeout: 240, draft: false, stopOnFirstError: false, flags: [], syncType: 'full', syncState },
      resources: [
        { path: 'main.tex', content: '\\documentclass{article}\\begin{document}x\\end{document}' },
        { path: 'img.png', url: 'http://blobs.cloudleaf.internal/internal/blob/aa?exp=1&sig=2', modified: 1 },
      ],
    },
  }
}

const success = (buildId: string) => ({
  compile: {
    status: 'success',
    buildId,
    stats: { 'latex-runs': 1 },
    timings: { compileE2E: 100 },
    outputFiles: [
      { url: `http://localhost:8080/project/${PID}/build/${buildId}/output/output.pdf`, path: 'output.pdf', type: 'pdf', build: buildId, size: 4 },
      { url: `http://localhost:8080/project/${PID}/build/${buildId}/output/output.log`, path: 'output.log', type: 'log', build: buildId },
      { url: `http://localhost:8080/project/${PID}/build/${buildId}/output/output.aux`, path: 'output.aux', type: 'aux', build: buildId },
    ],
  },
})

function clsiHandler(opts: { conflictOnIncremental?: boolean; buildIds?: string[] } = {}): Handler {
  const builds = [...(opts.buildIds ?? [BUILD1, BUILD2, BUILD2])]
  return async req => {
    const url = new URL(req.url)
    if (req.method === 'POST' && url.pathname === `/project/${PID}/compile`) {
      const body = (await req.json()) as ClsiCompileRequest
      if (opts.conflictOnIncremental && body.compile.options.syncType === 'incremental')
        return Response.json({ compile: { status: 'conflict', error: 'files out of sync' } }, { status: 409 })
      return Response.json(success(builds.shift() ?? BUILD2))
    }
    if (req.method === 'GET' && url.pathname.includes('/output/')) {
      const file = url.pathname.split('/output/')[1]
      return new Response(`${file}-bytes`, { headers: { 'content-type': 'application/octet-stream' } })
    }
    if (url.pathname.startsWith('/cloudleaf/aux/')) {
      if (req.method === 'GET') return new Response('TARDATA', { headers: { 'content-type': 'application/x-tar' } })
      return Response.json({ restored: 3 })
    }
    if (url.pathname.includes('/sync/')) return Response.json({ pdf: [{ page: 1, h: 1, v: 2, width: 3, height: 4 }] })
    return new Response('nope', { status: 404 })
  }
}

function setup(handler: Handler, extra: Partial<ConstructorParameters<typeof CompilerCore>[0]> = {}) {
  const container = new FakeContainer(handler)
  const bucket = new MemBucket()
  const storage = new MemStorage()
  const core = new CompilerCore({
    container,
    bucket: bucket as unknown as R2Bucket,
    storage,
    idleMs: 300_000,
    publicOrigin: 'https://cloudleaf.example.com',
    waitUntil: () => {},
    sleep: async () => {},
    ...extra,
  })
  const settle = () => Promise.all(core.pending)
  return { container, bucket, storage, core, settle }
}

describe('CompilerCore lifecycle', () => {
  it('starts the container on demand, polls /health and sets the inactivity timeout', async () => {
    const { container, core } = setup(clsiHandler())
    const r = await core.ensureReady()
    expect(r.fresh).toBe(true)
    expect(container.starts).toBe(1)
    expect(container.healthPolls).toBe(3)
    expect(container.idle).toBe(300_000)
    // no gateway → internet needed for blob URLs; no env passed (shell-escape can read env)
    expect(container.startOpts[0]).toEqual({ enableInternet: true })
    expect((await core.ensureReady()).fresh).toBe(false)
    expect(container.starts).toBe(1)
  })

  it('registers the blob intercept and disables internet when a gateway is available', async () => {
    const { container, core } = setup(clsiHandler(), { blobGateway: {} as Fetcher })
    await core.ensureReady()
    expect(container.intercepts).toEqual(['blobs.cloudleaf.internal'])
    expect(container.startOpts[0]).toEqual({ enableInternet: false })
  })

  it('shares one startup between concurrent callers', async () => {
    const { container, core } = setup(clsiHandler())
    await Promise.all([core.ensureReady(), core.ensureReady(), core.ensureReady()])
    expect(container.starts).toBe(1)
  })
})

describe('CompilerCore.compile', () => {
  it('full sync on fresh start (with aux restore), incremental afterwards, full again after sleep', async () => {
    const { container, bucket, core, settle } = setup(clsiHandler())
    await bucket.put(R2Keys.compileAuxCache(PID), 'OLDTAR')

    const r1 = await core.compile(PID, request())
    expect(r1.meta).toMatchObject({ fresh: true, syncType: 'full', retried: false, auxRestored: 3 })
    expect(r1.response.status).toBe('success')
    const put = container.requests.find(r => r.method === 'PUT')!
    expect(put.path).toBe(`/cloudleaf/aux/${PID}`)
    expect(put.body).toBe('OLDTAR')
    // public origin rewrite when no gateway
    const post1 = JSON.parse(container.requests.find(r => r.method === 'POST')!.body!) as ClsiCompileRequest
    expect(post1.compile.resources[1].url).toBe('https://cloudleaf.example.com/internal/blob/aa?exp=1&sig=2')
    await settle()

    container.requests = []
    const r2 = await core.compile(PID, request())
    expect(r2.meta).toMatchObject({ fresh: false, syncType: 'incremental', auxRestored: 0 })
    const post2 = JSON.parse(container.requests.find(r => r.method === 'POST')!.body!) as ClsiCompileRequest
    expect(post2.compile.options.syncType).toBe('incremental')
    expect(post2.compile.resources.map(r => r.path)).toEqual(['main.tex'])
    await settle()

    // changed tree/options → full
    const r3 = await core.compile(PID, request('state-2'))
    expect(r3.meta.syncType).toBe('full')
    await settle()

    container.sleepNow()
    await Promise.resolve()
    const r4 = await core.compile(PID, request('state-2'))
    expect(r4.meta).toMatchObject({ fresh: true, syncType: 'full' })
    expect(container.starts).toBe(2)
    await settle()
  })

  it('retries with a full sync on 409 conflict', async () => {
    const { container, core, settle } = setup(clsiHandler({ conflictOnIncremental: true }))
    await core.compile(PID, request())
    await settle()
    container.requests = []
    const r = await core.compile(PID, request())
    expect(r.meta).toMatchObject({ syncType: 'full', retried: true })
    const posts = container.requests.filter(x => x.method === 'POST').map(x => JSON.parse(x.body!).compile.options.syncType)
    expect(posts).toEqual(['incremental', 'full'])
    expect(r.response.status).toBe('success')
    await settle()
  })

  it('maps clsi output files to frontend URLs and persists pdf/log + aux snapshot to R2', async () => {
    const { bucket, storage, core, settle } = setup(clsiHandler())
    const r = await core.compile(PID, request())
    expect(r.response.outputFiles.map(f => f.url)).toEqual([
      `/project/${PID}/build/${BUILD1}/output/output.pdf`,
      `/project/${PID}/build/${BUILD1}/output/output.log`,
      `/project/${PID}/build/${BUILD1}/output/output.aux`,
    ])
    expect(r.response.outputFilesArchive?.url).toBe(`/project/${PID}/build/${BUILD1}/output/output.zip`)
    expect(r.response.compileGroup).toBe('standard')
    await settle()
    expect(await (await bucket.get(R2Keys.compileOutput(PID, BUILD1, 'output.pdf')))!.text()).toBe('output.pdf-bytes')
    expect(bucket.objects.has(R2Keys.compileOutput(PID, BUILD1, 'output.log'))).toBe(true)
    expect(bucket.objects.has(R2Keys.compileOutput(PID, BUILD1, 'output.aux'))).toBe(false)
    expect(await (await bucket.get(R2Keys.compileAuxCache(PID)))!.text()).toBe('TARDATA')
    expect(await storage.get(`last:${PID}`)).toMatchObject({ buildId: BUILD1, files: ['output.pdf', 'output.log'] })

    await core.compile(PID, request())
    await settle()
    // previous build's R2 copies are removed
    expect(bucket.objects.has(R2Keys.compileOutput(PID, BUILD1, 'output.pdf'))).toBe(false)
    expect(bucket.objects.has(R2Keys.compileOutput(PID, BUILD2, 'output.pdf'))).toBe(true)
  })

  it('returns unavailable when the container never becomes healthy', async () => {
    const container = new FakeContainer(clsiHandler(), Number.POSITIVE_INFINITY)
    const realNow = Date.now
    let t = 0
    Date.now = () => (t += 10_000)
    try {
      const core = new CompilerCore({
        container,
        bucket: new MemBucket() as unknown as R2Bucket,
        storage: new MemStorage(),
        idleMs: 1000,
        publicOrigin: 'https://x',
        waitUntil: () => {},
        sleep: async () => {},
      })
      const r = await core.compile(PID, request())
      expect(r.response.status).toBe('unavailable')
    } finally {
      Date.now = realNow
    }
  })

  it('no container: compiles report unavailable and log one concise warning (no stack per compile)', async () => {
    const fail = () => {
      throw new ContainerUnavailableError('no compile container')
    }
    const logs: unknown[][] = []
    CompilerCore.warnedNoContainer = false
    const mk = () => new CompilerCore({
      container: { running: false, start: fail, monitor: fail, getTcpPort: fail, setInactivityTimeout: fail } as any,
      bucket: new MemBucket() as unknown as R2Bucket,
      storage: new MemStorage(),
      idleMs: 1000,
      publicOrigin: 'https://x',
      waitUntil: () => {},
      sleep: async () => {},
      log: (...a) => logs.push(a),
    })
    // a re-created DO instance (eviction) does not repeat the warning either
    for (const core of [mk(), mk()]) for (let i = 0; i < 2; i++) expect((await core.compile(PID, request())).response.status).toBe('unavailable')
    expect(logs).toHaveLength(1)
    expect(logs[0]).toHaveLength(1)
    expect(typeof logs[0][0]).toBe('string')
    expect(logs[0][0]).toContain('no compile container')
  })

  it('passes through failure/timedout statuses with log output files', async () => {
    const handler: Handler = async req => {
      if (req.method === 'POST')
        return Response.json({
          compile: {
            status: 'timedout',
            buildId: BUILD1,
            outputFiles: [{ url: 'http://x/y', path: 'output.log', type: 'log', build: BUILD1 }],
          },
        })
      return new Response('log', { status: 200 })
    }
    const { core, settle } = setup(handler)
    const r = await core.compile(PID, request())
    expect(r.response.status).toBe('timedout')
    expect(r.response.outputFiles[0].url).toBe(`/project/${PID}/build/${BUILD1}/output/output.log`)
    await settle()
  })

  it('maps HTTP errors without JSON bodies', async () => {
    const { core } = setup(async () => new Response('busy', { status: 423 }))
    const r = await core.compile(PID, request())
    expect(r.response.status).toBe('compile-in-progress')
  })
})

describe('CompilerCore outputs, sync, cache', () => {
  it('getOutput never starts the container and forwards Range', async () => {
    let seenRange: string | null = null
    const { container, core } = setup(async req => {
      seenRange = req.headers.get('range')
      return new Response('pdf', { status: 206 })
    })
    expect(await core.getOutput(PID, BUILD1, 'output.pdf', new Headers())).toBeNull()
    expect(container.starts).toBe(0)
    await core.ensureReady()
    const res = await core.getOutput(PID, BUILD1, 'output.pdf', new Headers({ range: 'bytes=0-99' }))
    expect(res?.status).toBe(206)
    expect(seenRange).toBe('bytes=0-99')
  })

  it('getOutput re-encodes path segments and refuses traversal/query/fragment and bad build ids', async () => {
    const seen: string[] = []
    const { container, core } = setup(async req => {
      seen.push(new URL(req.url).pathname + new URL(req.url).search)
      return new Response('x', { status: 200 })
    })
    await core.ensureReady()
    container.requests.length = 0
    seen.length = 0
    for (const f of ['%2e%2e/%2e%2e/other/output.pdf', '..', 'a/../b', 'output.pdf?x', 'output.pdf#x', '%3f', 'a\\b', ''])
      expect(await core.getOutput(PID, BUILD1, f, new Headers()), f).toBeNull()
    expect(await core.getOutput(PID, '../x', 'output.pdf', new Headers())).toBeNull()
    expect(await core.getOutput(PID, `${BUILD1}/..`, 'output.pdf', new Headers())).toBeNull()
    expect(seen).toEqual([])
    expect((await core.getOutput(PID, BUILD1, 'figs/fig 1.pdf', new Headers()))?.status).toBe(200)
    expect((await core.getOutput(PID, BUILD1, 'output.log', new Headers()))?.status).toBe(200)
    expect(seen).toEqual([`/project/${PID}/build/${BUILD1}/output/figs/fig%201.pdf`, `/project/${PID}/build/${BUILD1}/output/output.log`])
  })

  it('sync after wake restores the aux snapshot (synctex) and drops buildId', async () => {
    const { container, bucket, core } = setup(clsiHandler())
    await bucket.put(R2Keys.compileAuxCache(PID), 'TAR')
    const res = await core.sync(PID, 'code', { file: 'main.tex', line: '3', column: '0', buildId: BUILD1, junk: 'x' })
    expect(res.status).toBe(200)
    const paths = container.requests.map(r => `${r.method} ${r.path}`)
    expect(paths[0]).toBe(`PUT /cloudleaf/aux/${PID}?force=1`)
    expect(paths[1]).toBe(`GET /project/${PID}/sync/code?file=main.tex&line=3&column=0`)
  })

  it('stores the fingerprint of a successful build and replays it from R2 without the container', async () => {
    const { container, core, settle } = setup(clsiHandler())
    await core.compile(PID, request(), { fingerprint: 'fp-1' })
    await settle()
    const startsBefore = container.starts
    const hit = await core.cachedBuild(PID, 'fp-1')
    expect(hit?.fresh).toBe(true)
    expect(hit?.response.outputFiles.map(f => f.path)).toEqual(['output.pdf', 'output.log']) // only files kept in R2
    expect(hit?.response.outputFilesArchive).toBeNull()
    expect((await core.cachedBuild(PID, 'fp-2'))?.fresh).toBe(false) // changed project: stale, still shown
    expect(container.starts).toBe(startsBefore)
    await core.clearCache(PID) // "Recompile from scratch" invalidates it
    expect((await core.cachedBuild(PID, 'fp-1'))?.fresh).toBe(false)
  })

  it('does not offer failed builds or builds without a fingerprint for reuse', async () => {
    const { core, settle } = setup(clsiHandler())
    await core.compile(PID, request())
    await settle()
    expect(await core.cachedBuild(PID, 'anything')).toBeNull()
  })

  it('clearCache deletes the R2 aux snapshot and the compile dir', async () => {
    const { container, bucket, core } = setup(clsiHandler())
    await bucket.put(R2Keys.compileAuxCache(PID), 'TAR')
    await core.ensureReady()
    await core.clearCache(PID)
    expect(bucket.objects.has(R2Keys.compileAuxCache(PID))).toBe(false)
    expect(container.requests.at(-1)).toMatchObject({ method: 'DELETE', path: `/project/${PID}` })
  })
})
