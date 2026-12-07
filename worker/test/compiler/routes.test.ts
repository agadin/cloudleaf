import { afterEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv, Env, ProjectEntity } from '../../src/contracts'
import { R2Keys } from '../../src/contracts'
import { compileApp, parseRange, setCompileDeps, type CompilerStub } from '../../src/compiler/routes'
import type { ClsiCompileRequest } from '../../src/compiler/clsi'
import type { CompileOptions, CompileResult, LastBuild } from '../../src/compiler/core'
import { verifyPath } from '../../src/lib/sign'
import { MemBucket } from './mocks'

const PID = '0123456789abcdef01234567'
const ROOT = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const MAIN = 'bbbbbbbbbbbbbbbbbbbbbbbb'
const CHAP = 'cccccccccccccccccccccccc'
const IMG = 'dddddddddddddddddddddddd'
const IMG_HASH = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'
const BUILD = '18c3f2a1b2c-0123456789abcdef'
const USER = { id: 'ffffffffffffffffffffffff', email: 'me@example.com', firstName: 'A', lastName: 'B' }

const entities: ProjectEntity[] = [
  { id: ROOT, type: 'folder', name: 'rootFolder', parentId: null, path: '', created: '2024-01-01T00:00:00.000Z' },
  { id: MAIN, type: 'doc', name: 'main.tex', parentId: ROOT, path: 'main.tex', created: '2024-01-01T00:00:00.000Z' },
  { id: CHAP, type: 'doc', name: 'intro.tex', parentId: ROOT, path: 'chapters/intro.tex', created: '2024-01-01T00:00:00.000Z' },
  { id: IMG, type: 'file', name: 'fig 1.png', parentId: ROOT, path: 'img/fig 1.png', hash: IMG_HASH, size: 3, created: '2024-01-02T00:00:00.000Z' },
]
const docs = { [MAIN]: { lines: ['\\documentclass{article}', '\\begin{document}', '\\input{chapters/intro}', '\\end{document}'], version: 3 }, [CHAP]: { lines: ['Hi'], version: 1 } }

class FakeStub implements CompilerStub {
  compiled: ClsiCompileRequest[] = []
  stopped = 0
  cleared = 0
  last: LastBuild | undefined
  outputs = new Map<string, Response>()
  fetched: Request[] = []
  fp: string | undefined
  async cachedBuild(_pid: string, fingerprint: string) {
    if (!this.fp) return null
    return {
      fresh: fingerprint === this.fp,
      response: { status: 'success', outputFiles: [{ path: 'output.pdf', url: `/project/${PID}/build/${BUILD}/output/output.pdf`, type: 'pdf', build: BUILD }], compileGroup: 'standard', outputUrlPrefix: '', buildId: BUILD },
    }
  }
  async compile(_pid: string, req: ClsiCompileRequest, opts?: CompileOptions): Promise<CompileResult> {
    this.compiled.push(req)
    this.fp = opts?.fingerprint
    return {
      httpStatus: 200,
      meta: { fresh: true, syncType: 'full', retried: false, auxRestored: 0 },
      response: {
        status: 'success',
        outputFiles: [{ path: 'output.pdf', url: `/project/${PID}/build/${BUILD}/output/output.pdf`, type: 'pdf', build: BUILD }],
        compileGroup: 'standard',
        outputUrlPrefix: '',
        buildId: BUILD,
      },
    }
  }
  async stop() {
    this.stopped++
  }
  async clearCache() {
    this.cleared++
  }
  async lastBuild() {
    return this.last
  }
  async fetch(req: Request) {
    this.fetched.push(req)
    const u = new URL(req.url)
    if (u.pathname.startsWith('/sync/')) return Response.json({ pdf: [{ page: 2, h: 1, v: 1, width: 1, height: 1 }] })
    if (u.pathname.startsWith('/wordcount/')) return Response.json({ texcount: { textWords: 42 } })
    const key = u.pathname.startsWith('/output/') ? `${u.pathname}/${u.searchParams.get('file')}` : u.pathname
    return this.outputs.get(key)?.clone() ?? new Response('nf', { status: 404 })
  }
}

function setup(opts: { compiler?: string; rootDocId?: string | null; entities?: ProjectEntity[]; allowed?: boolean } = {}) {
  const stub = new FakeStub()
  const bucket = new MemBucket()
  setCompileDeps({
    getProject: async (_env, id) =>
      opts.allowed === false || id !== PID ? null : { id, name: 'My Report (v2)', compiler: opts.compiler ?? 'xelatex', rootDocId: opts.rootDocId ?? null },
    listEntities: async () => opts.entities ?? entities,
    getAllDocs: async () => docs,
    compiler: () => stub,
  })
  const env = { BLOBS: bucket, SIGNING_KEY: 'k', APP_ORIGIN: 'https://x' } as unknown as Env
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('user', USER)
    await next()
  })
  app.route('/', compileApp)
  const req = (path: string, init?: RequestInit) => app.request(path, init, env)
  return { stub, bucket, req, env }
}

afterEach(() => setCompileDeps())

describe('reusing the last PDF of an unchanged project', () => {
  const body = JSON.stringify({ rootDoc_id: MAIN, draft: false, check: 'silent', stopOnFirstError: false, editorId: 'e1' })
  const post = (req: (p: string, i?: RequestInit) => Response | Promise<Response>, path: string, b = body) =>
    req(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: b })

  it('automatic compiles of an unchanged project replay the last build without compiling; manual ones always compile', async () => {
    const { stub, req } = setup()
    await post(req, `/project/${PID}/compile?auto_compile=true`)
    expect(stub.compiled).toHaveLength(1)
    // same content, other editor session: replayed
    const again = (await (await post(req, `/project/${PID}/compile?auto_compile=true`, body.replace('e1', 'e2'))).json()) as Record<string, unknown>
    expect(stub.compiled).toHaveLength(1)
    expect(again).toMatchObject({ status: 'success', fromCache: true })
    expect(again).not.toHaveProperty('buildId')
    // manual "Recompile": runs TeX
    await post(req, `/project/${PID}/compile`)
    expect(stub.compiled).toHaveLength(2)
  })

  it('compiles again once a doc changes, or when options (draft) change', async () => {
    const { stub, req } = setup()
    await post(req, `/project/${PID}/compile?auto_compile=true`)
    const saved = docs[CHAP].lines
    docs[CHAP].lines = ['Hi there']
    try {
      await post(req, `/project/${PID}/compile?auto_compile=true`)
      expect(stub.compiled).toHaveLength(2)
    } finally {
      docs[CHAP].lines = saved
    }
    await post(req, `/project/${PID}/compile?auto_compile=true`, body.replace('"draft":false', '"draft":true'))
    expect(stub.compiled).toHaveLength(3)
  })

  it('POST /compile/last: none before any build, fresh while unchanged, stale (still shown) after an edit', async () => {
    const { stub, req } = setup()
    expect(await (await post(req, `/project/${PID}/compile/last`)).json()).toEqual({ status: 'none' })
    await post(req, `/project/${PID}/compile`)
    const fresh = (await (await post(req, `/project/${PID}/compile/last`)).json()) as { status: string; fresh: boolean; response: Record<string, unknown> }
    expect(fresh).toMatchObject({ status: 'ok', fresh: true, response: { status: 'success', fromCache: true } })
    expect(fresh.response).not.toHaveProperty('buildId')
    const saved = docs[MAIN].lines
    docs[MAIN].lines = [...saved, '% edited']
    try {
      expect(await (await post(req, `/project/${PID}/compile/last`)).json()).toMatchObject({ status: 'ok', fresh: false })
    } finally {
      docs[MAIN].lines = saved
    }
    expect(stub.compiled).toHaveLength(1)
  })

  it('404s /compile/last for projects the user cannot access', async () => {
    const { req } = setup({ allowed: false })
    expect((await post(req, `/project/${PID}/compile/last`)).status).toBe(404)
  })
})

describe('POST /project/:id/compile', () => {
  it('builds a full clsi request (docs inline, binaries as signed hash-in-path URLs) and returns the frontend shape', async () => {
    const { stub, req } = setup()
    const res = await req(`/project/${PID}/compile?auto_compile=true&file_line_errors=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rootDoc_id: MAIN, draft: false, check: 'silent', incrementalCompilesEnabled: true, stopOnFirstError: false, editorId: '6f1d0b8e-1a2b-4c3d-8e9f-0123456789ab' }),
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as Record<string, unknown>
    expect(json).toMatchObject({ status: 'success', compileGroup: 'standard', outputUrlPrefix: '' })
    expect(json).not.toHaveProperty('buildId')
    const c = stub.compiled[0].compile
    expect(c.rootResourcePath).toBe('main.tex')
    expect(c.options).toMatchObject({ compiler: 'xelatex', timeout: 240, flags: ['-file-line-error'], syncType: 'full', editorId: '6f1d0b8e-1a2b-4c3d-8e9f-0123456789ab' })
    expect(c.options.syncState).toMatch(/^[0-9a-f]{40}$/)
    expect(c.resources.find(r => r.path === 'main.tex')?.content).toBe(docs[MAIN].lines.join('\n'))
    expect(c.resources.find(r => r.path === 'chapters/intro.tex')?.content).toBe('Hi')
    const img = c.resources.find(r => r.path === 'img/fig 1.png')!
    expect(img.modified).toBe(Date.parse('2024-01-02T00:00:00.000Z'))
    const u = new URL(img.url!)
    expect(u.host).toBe('blobs.cloudleaf.internal')
    expect(u.pathname).toBe(`/internal/blob/${IMG_HASH}`)
    expect(await verifyPath('k', u.pathname, u.searchParams.get('exp'), u.searchParams.get('sig'))).toBe(true)
    expect(c.resources.some(r => r.path === '')).toBe(false) // root folder never sent
  })

  it('falls back to main.tex / project compiler and rejects projects without a main file', async () => {
    const s1 = setup({ compiler: 'pdflatex' })
    await s1.req(`/project/${PID}/compile`, { method: 'POST', body: '{}' })
    expect(s1.stub.compiled[0].compile).toMatchObject({ rootResourcePath: 'main.tex', options: { compiler: 'pdflatex', flags: [] } })

    const s2 = setup({ entities: entities.filter(e => e.id !== MAIN && e.id !== CHAP) })
    const res = await s2.req(`/project/${PID}/compile`, { method: 'POST', body: '{}' })
    expect(await res.json()).toMatchObject({ status: 'validation-problems', validationProblems: { mainFile: 'no main file specified' } })
    expect(s2.stub.compiled).toHaveLength(0)
  })

  it('404s for unknown / inaccessible projects', async () => {
    const { req } = setup({ allowed: false })
    expect((await req(`/project/${PID}/compile`, { method: 'POST', body: '{}' })).status).toBe(404)
    expect((await req(`/project/not-an-id/compile`, { method: 'POST', body: '{}' })).status).toBe(404)
  })
})

describe('output files', () => {
  it('proxies from the container while awake (Range passthrough)', async () => {
    const { stub, req } = setup()
    stub.outputs.set(`/output/${PID}/${BUILD}/output.pdf`, new Response('PD', { status: 206, headers: { 'content-range': 'bytes 0-1/10', 'content-length': '2' } }))
    const res = await req(`/project/${PID}/build/${BUILD}/output/output.pdf?compileGroup=standard&enable_pdf_caching=false`, { headers: { range: 'bytes=0-1' } })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 0-1/10')
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(stub.fetched[0].headers.get('range')).toBe('bytes=0-1')
    expect(await res.text()).toBe('PD')
  })

  it('falls back to R2 with Range/206, 416 and HEAD when the container is asleep', async () => {
    const { bucket, req } = setup()
    await bucket.put(R2Keys.compileOutput(PID, BUILD, 'output.pdf'), '%PDF-1.7 hello')
    const full = await req(`/project/${PID}/build/${BUILD}/output/output.pdf`)
    expect(full.status).toBe(200)
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(await full.text()).toBe('%PDF-1.7 hello')
    const part = await req(`/project/${PID}/build/${BUILD}/output/output.pdf`, { headers: { range: 'bytes=9-' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 9-13/14')
    expect(await part.text()).toBe('hello')
    const suffix = await req(`/project/${PID}/build/${BUILD}/output/output.pdf`, { headers: { range: 'bytes=-5' } })
    expect(await suffix.text()).toBe('hello')
    const bad = await req(`/project/${PID}/build/${BUILD}/output/output.pdf`, { headers: { range: 'bytes=100-' } })
    expect(bad.status).toBe(416)
    const head = await req(`/project/${PID}/build/${BUILD}/output/output.pdf`, { method: 'HEAD' })
    expect(head.headers.get('content-length')).toBe('14')
    const missing = await req(`/project/${PID}/build/${BUILD}/output/output.log`)
    expect(missing.status).toBe(404)
  })

  it('serves the per-user URL variant and rejects traversal / bad build ids', async () => {
    const { bucket, req } = setup()
    await bucket.put(R2Keys.compileOutput(PID, BUILD, 'output.log'), 'LOG')
    const res = await req(`/project/${PID}/user/ffffffffffffffffffffffff/build/${BUILD}/output/output.log`)
    expect(await res.text()).toBe('LOG')
    expect(res.headers.get('content-type')).toContain('text/plain')
    expect((await req(`/project/${PID}/build/zz/output/output.log`)).status).toBe(404)
    expect((await req(`/project/${PID}/build/${BUILD}/output/..%2F..%2Fx`)).status).toBe(404)
  })

  it('rejects encoded dot segments, query and fragment chars on both output routes without reaching the compiler', async () => {
    const { stub, bucket, req } = setup()
    await bucket.put(R2Keys.compileOutput(PID, BUILD, 'output.log'), 'LOG')
    const OTHER = 'fedcba9876543210fedcba98'
    const evil = [
      `%252e%252e/%252e%252e/%252e%252e/${OTHER}/output.pdf`,
      '%252e%252e',
      '%2e%2e%2F%2e%2e%2Fx',
      'output.pdf%3fx=1',
      'output.pdf%253fx=1',
      'output.pdf%23frag',
      'output.pdf%2523frag',
      'a%5Cb.log',
      'a%00b.log',
      '%25',
      'a//b.log',
    ]
    for (const prefix of [`/project/${PID}/build/${BUILD}/output/`, `/project/${PID}/user/ffffffffffffffffffffffff/build/${BUILD}/output/`]) {
      for (const p of evil) expect((await req(prefix + p)).status, prefix + p).toBe(404)
    }
    expect(stub.fetched).toHaveLength(0)
  })

  it('passes nested and ordinary output paths to the compiler decoded exactly once, as a query param', async () => {
    const { stub, req } = setup()
    stub.outputs.set(`/output/${PID}/${BUILD}/figs/fig 1-a_b.pdf`, new Response('F'))
    const res = await req(`/project/${PID}/build/${BUILD}/output/figs/fig%201-a_b.pdf`)
    expect(await res.text()).toBe('F')
    const u = new URL(stub.fetched[0].url)
    expect(u.pathname).toBe(`/output/${PID}/${BUILD}`)
    expect(u.searchParams.get('file')).toBe('figs/fig 1-a_b.pdf')
    const log = await req(`/project/${PID}/user/ffffffffffffffffffffffff/build/${BUILD}/output/output.log`)
    expect(log.status).toBe(404) // not in container or R2
    expect(new URL(stub.fetched[1].url).searchParams.get('file')).toBe('output.log')
  })

  it('download routes set Content-Disposition; latest PDF uses the last build', async () => {
    const { stub, bucket, req } = setup()
    await bucket.put(R2Keys.compileOutput(PID, BUILD, 'output.pdf'), '%PDF')
    const dl = await req(`/download/project/${PID}/build/${BUILD}/output/output.pdf?popupDownload=true`)
    expect(dl.headers.get('content-disposition')).toMatch(/^attachment; filename="My_Report__v2_.pdf"/)
    expect(dl.headers.get('content-type')).toBe('application/pdf')
    expect((await req(`/project/${PID}/output/output.pdf`)).status).toBe(404)
    stub.last = { buildId: BUILD, files: ['output.pdf'], status: 'success', at: 1 }
    const latest = await req(`/project/${PID}/output/output.pdf`)
    expect(latest.headers.get('content-disposition')).toMatch(/^inline/)
    expect(await latest.text()).toBe('%PDF')
  })
})

describe('stop / clear cache / sync / wordcount', () => {
  it('stop → 200, clear cache → 204', async () => {
    const { stub, req } = setup()
    expect((await req(`/project/${PID}/compile/stop`, { method: 'POST' })).status).toBe(200)
    expect((await req(`/project/${PID}/output`, { method: 'DELETE' })).status).toBe(204)
    expect(stub.stopped).toBe(1)
    expect(stub.cleared).toBe(1)
  })

  it('sync/code validates and forwards only known params', async () => {
    const { stub, req } = setup()
    const res = await req(`/project/${PID}/sync/code?file=./chapters/intro.tex&line=4&column=2&clsiserverid=x&editorId=abc&buildId=${BUILD}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ pdf: [{ page: 2, h: 1, v: 1, width: 1, height: 1 }], downloadedFromCache: false })
    const u = new URL(stub.fetched[0].url)
    expect(u.pathname).toBe(`/sync/code/${PID}`)
    expect(u.searchParams.get('file')).toBe('chapters/intro.tex')
    expect((await req(`/project/${PID}/sync/code?file=../etc/passwd&line=1&column=1`)).status).toBe(400)
    expect((await req(`/project/${PID}/sync/pdf?page=1&h=1.5&v=x`)).status).toBe(400)
    expect((await req(`/project/${PID}/sync/pdf?page=1&h=1.5&v=2`)).status).toBe(200)
  })

  it('wordcount posts the compile request to the DO', async () => {
    const { stub, req } = setup()
    const res = await req(`/project/${PID}/wordcount`)
    expect(await res.json()).toEqual({ texcount: { textWords: 42 } })
    const body = JSON.parse(await stub.fetched[0].text())
    expect(body.file).toBe('main.tex')
    expect(body.request.compile.resources.length).toBe(3)
  })
})

describe('parseRange', () => {
  it('handles open, closed, suffix, invalid and unsatisfiable ranges', () => {
    expect(parseRange('bytes=0-9', 100)).toEqual({ offset: 0, length: 10 })
    expect(parseRange('bytes=90-', 100)).toEqual({ offset: 90, length: 10 })
    expect(parseRange('bytes=-10', 100)).toEqual({ offset: 90, length: 10 })
    expect(parseRange('bytes=95-200', 100)).toEqual({ offset: 95, length: 5 })
    expect(parseRange('bytes=0-1,5-6', 100)).toBeUndefined()
    expect(parseRange('bytes=100-', 100)).toBeNull()
    expect(parseRange(null, 100)).toBeUndefined()
  })
})
