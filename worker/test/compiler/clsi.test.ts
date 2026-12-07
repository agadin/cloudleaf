import { describe, expect, it } from 'vitest'
import { compileFingerprint, computeSyncState, isSafeOutputPath, isSafeRelPath, resolveRootResourcePath, toFrontendResponse, toIncremental } from '../../src/compiler/clsi'
import { isAuxPath } from '../../../compiler/agent/agent.mjs'
import type { ProjectEntity } from '../../src/contracts'
import type { ClsiCompileRequest } from '../../src/compiler/clsi'

const e = (id: string, type: ProjectEntity['type'], path: string, hash?: string): ProjectEntity => ({
  id,
  type,
  name: path.split('/').pop()!,
  parentId: null,
  path,
  hash,
  created: '2024-01-01T00:00:00Z',
})

describe('clsi helpers', () => {
  it('resolves the root resource like web', () => {
    const ents = [e('a', 'doc', 'report.tex'), e('b', 'doc', 'main.tex'), e('c', 'doc', 'refs.bib')]
    expect(resolveRootResourcePath(ents, 'a')).toBe('report.tex')
    expect(resolveRootResourcePath(ents, 'zz', 'report.tex')).toBe('report.tex')
    expect(resolveRootResourcePath(ents, null)).toBe('main.tex')
    expect(resolveRootResourcePath([e('a', 'doc', 'x/thesis.tex'), e('c', 'doc', 'refs.bib')], null)).toBe('x/thesis.tex')
    expect(resolveRootResourcePath([e('a', 'doc', 'a.tex'), e('b', 'doc', 'b.tex')], null)).toBeNull()
  })

  it('sync state changes with paths, file hashes and options only', async () => {
    const base = [e('a', 'doc', 'main.tex'), e('f', 'file', 'img.png', '1'.repeat(40))]
    const s1 = await computeSyncState(base, { compiler: 'pdflatex' })
    expect(await computeSyncState([...base].reverse(), { compiler: 'pdflatex' })).toBe(s1)
    expect(await computeSyncState([base[0], e('f', 'file', 'img.png', '2'.repeat(40))], { compiler: 'pdflatex' })).not.toBe(s1)
    expect(await computeSyncState(base, { compiler: 'xelatex' })).not.toBe(s1)
  })

  it('rejects unsafe paths', () => {
    expect(isSafeRelPath('a/b.tex')).toBe(true)
    for (const p of ['', '/a', 'a/../b', './a', 'a//b', 'a\\b']) expect(isSafeRelPath(p)).toBe(false)
    expect(isSafeRelPath('a\u0000b')).toBe(false)
    for (const p of ['output.pdf', 'figs/fig 1.pdf', 'a-b_c.log']) expect(isSafeOutputPath(p)).toBe(true)
    for (const p of ['%2e%2e/x', 'a%3fb', 'a?b', 'a#b', '..', 'a\\b']) expect(isSafeOutputPath(p)).toBe(false)
  })

  it('incremental requests carry only inline docs', () => {
    const r = toIncremental({
      compile: {
        rootResourcePath: 'main.tex',
        options: { compiler: 'pdflatex', timeout: 1, draft: false, stopOnFirstError: false, flags: [], syncType: 'full', syncState: 's' },
        resources: [{ path: 'main.tex', content: 'x' }, { path: 'a.png', url: 'http://h/a' }],
      },
    })
    expect(r.compile.options.syncType).toBe('incremental')
    expect(r.compile.resources).toEqual([{ path: 'main.tex', content: 'x' }])
  })

  it('drops unsafe output paths and keeps pdf metadata', () => {
    const r = toFrontendResponse('p'.repeat(24), {
      compile: {
        status: 'success',
        buildId: 'b-1',
        outputFiles: [
          { path: 'output.pdf', url: 'http://x/a', type: 'pdf', build: 'b-1', size: 9 },
          { path: '../x', url: 'http://x/b', build: 'b-1' },
        ],
      },
    })
    expect(r.outputFiles).toHaveLength(1)
    expect(r.outputFiles[0]).toMatchObject({ size: 9, ranges: [] })
  })
})

describe('aux agent allow-list', () => {
  it('keeps latexmk intermediates and minted caches, nothing else', () => {
    for (const p of ['output.aux', 'output.toc', 'output.bbl', 'output.fdb_latexmk', 'output.synctex.gz', 'chapters/intro.aux', '_minted-output/abc.pygtex', 'output-figure0.pdf', 'output.run.xml'])
      expect(isAuxPath(p), p).toBe(true)
    for (const p of ['output.pdf', 'output.log', 'main.tex', 'img.png', '../output.aux', '/etc/output.aux', '.project-sync-state', 'a/../output.aux'])
      expect(isAuxPath(p), p).toBe(false)
  })
})

describe('compileFingerprint', () => {
  const base = (url: string, content = 'x', opts: Record<string, unknown> = {}): ClsiCompileRequest => ({
    compile: {
      rootResourcePath: 'main.tex',
      options: { compiler: 'pdflatex', timeout: 240, draft: false, stopOnFirstError: false, flags: [], syncType: 'full', syncState: 's', editorId: 'a', ...opts },
      resources: [
        { path: 'main.tex', content },
        { path: 'img.png', url, modified: 1 },
      ],
    },
  })
  it('ignores volatile parts (blob URL signature, timeout, sync type, editor) and resource order', async () => {
    const a = await compileFingerprint(base('http://b/internal/blob/aa?exp=1&sig=1'))
    const b = base('http://b/internal/blob/aa?exp=9&sig=9', 'x', { timeout: 60, syncType: 'incremental', editorId: 'b' })
    b.compile.resources.reverse()
    expect(await compileFingerprint(b)).toBe(a)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })
  it('changes with doc text, binary content, root file and output options', async () => {
    const a = await compileFingerprint(base('http://b/internal/blob/aa?sig=1'))
    expect(await compileFingerprint(base('http://b/internal/blob/aa?sig=1', 'y'))).not.toBe(a)
    expect(await compileFingerprint(base('http://b/internal/blob/bb?sig=1'))).not.toBe(a)
    expect(await compileFingerprint(base('http://b/internal/blob/aa?sig=1', 'x', { compiler: 'xelatex' }))).not.toBe(a)
    expect(await compileFingerprint(base('http://b/internal/blob/aa?sig=1', 'x', { draft: true }))).not.toBe(a)
    const r = base('http://b/internal/blob/aa?sig=1')
    r.compile.rootResourcePath = 'other.tex'
    expect(await compileFingerprint(r)).not.toBe(a)
  })
})
