// Dashboard dropzone: the folder walk and drop classification
// (frontend/web/frontend/js/features/project-list/components/cloudleaf/dropzone-collect.ts).
// Real directory entries can't be created outside a real OS drag, so the FileSystemEntry /
// FileSystemHandle APIs are mocked here; the rest of the dropzone is covered by tests/e2e/s7-dropzone.mjs.
import { describe, expect, it } from 'vitest'
import {
  dragCarriesZip,
  type EntryLike,
  type HandleLike,
  isFileDrag,
  resolveDropSources,
  snapshotDataTransfer,
  sourcesFromInputFiles,
  suggestProjectName,
  walkEntry,
  walkHandle,
} from '../../../frontend/web/frontend/js/features/project-list/components/cloudleaf/dropzone-collect'

type Tree = { [name: string]: string | Tree }

const fileOf = (name: string, text: string) => new File([text], name)

/** webkitGetAsEntry()-style mock; readEntries returns `batch` entries per call like Chrome (100). */
function entryTree(name: string, tree: Tree, batch = 2): EntryLike {
  return {
    name,
    isFile: false,
    isDirectory: true,
    createReader() {
      const kids: EntryLike[] = Object.entries(tree).map(([n, v]) =>
        typeof v === 'string'
          ? { name: n, isFile: true, isDirectory: false, file: ok => setTimeout(() => ok(fileOf(n, v))) }
          : entryTree(n, v, batch),
      )
      let pos = 0
      return {
        readEntries(ok) {
          const out = kids.slice(pos, pos + batch)
          pos += out.length
          setTimeout(() => ok(out))
        },
      }
    },
  }
}

function handleTree(name: string, tree: Tree): HandleLike {
  return {
    kind: 'directory',
    name,
    async *values() {
      for (const [n, v] of Object.entries(tree)) {
        yield typeof v === 'string' ? { kind: 'file' as const, name: n, getFile: async () => fileOf(n, v) } : handleTree(n, v)
      }
    },
  }
}

const PAPER: Tree = {
  'main.tex': '\\documentclass{article}',
  'refs.bib': '@book{x}',
  'main.aux': 'aux',
  'main.log': 'log',
  '.DS_Store': 'x',
  '.latexmkrc': '$pdf_mode=1;',
  figures: { 'a.png': 'png', 'b.pdf': 'pdf', sub: { 'c.png': 'png' } },
  '.git': { HEAD: 'ref', objects: { aa: 'x' } },
  __MACOSX: { '._main.tex': 'x' },
  '.vscode': { 'settings.json': '{}' },
  node_modules: { x: { 'y.js': '' } },
  sections: { 'intro.tex': 'hi', 'intro.synctex.gz': 'z' },
}

describe('walkEntry (webkitGetAsEntry)', () => {
  it('walks the whole tree in batches, relative to the dropped folder, with the zip ignore rules', async () => {
    const r = await walkEntry(entryTree('paper', PAPER))
    expect(r.files.map(f => f.path)).toEqual([
      '.latexmkrc',
      'figures/a.png',
      'figures/b.pdf',
      'figures/sub/c.png',
      'main.tex',
      'refs.bib',
      'sections/intro.tex',
    ])
    expect(r.ignored.sort()).toEqual(
      ['.DS_Store', '.git/', '.vscode/', '__MACOSX/', 'main.aux', 'main.log', 'node_modules/', 'sections/intro.synctex.gz'].sort(),
    )
    expect(r.errors).toEqual([])
    expect(await r.files.find(f => f.path === 'main.tex')!.file.text()).toBe('\\documentclass{article}')
  })

  it('stops at the file cap and says so', async () => {
    const big: Tree = {}
    for (let i = 0; i < 12; i++) big[`f${String(i).padStart(2, '0')}.tex`] = 'x'
    const r = await walkEntry(entryTree('big', big, 5), 10)
    expect(r.files).toHaveLength(10)
    expect(r.errors[0]).toMatch(/more than 10 files/)
  })

  it('reports unreadable files and folders instead of failing', async () => {
    const root = entryTree('p', { 'ok.tex': 'x' })
    const broken: EntryLike = {
      name: 'p',
      isFile: false,
      isDirectory: true,
      createReader: () => ({
        readEntries: ok =>
          ok([
            ...[{ name: 'bad.tex', isFile: true, isDirectory: false, file: (_ok: any, err: any) => err(new Error('nope')) }],
            { name: 'locked', isFile: false, isDirectory: true, createReader: () => ({ readEntries: (_o: any, err: any) => err(new Error('denied')) }) },
          ] as EntryLike[]),
      }),
    }
    // first call returns the two entries, the second must return [] → wrap
    let calls = 0
    const once: EntryLike = {
      ...broken,
      createReader: () => ({
        readEntries: (ok, err) => (calls++ === 0 ? broken.createReader!().readEntries(ok, err) : ok([])),
      }),
    }
    const r = await walkEntry(once)
    expect(r.files).toEqual([])
    expect(r.errors.sort()).toEqual(['bad.tex: could not be read', 'locked/: could not be read'])
    expect((await walkEntry(root)).files.map(f => f.path)).toEqual(['ok.tex'])
  })
})

describe('walkHandle (getAsFileSystemHandle)', () => {
  it('gives the same result as the entry walk', async () => {
    const a = await walkEntry(entryTree('paper', PAPER))
    const b = await walkHandle(handleTree('paper', PAPER))
    expect(b.files.map(f => f.path)).toEqual(a.files.map(f => f.path))
    expect(b.ignored.sort()).toEqual(a.ignored.sort())
  })
})

describe('drop classification', () => {
  const item = (file: File | null, entry: EntryLike | null, type = '') => ({
    kind: 'file',
    type,
    getAsFile: () => file,
    webkitGetAsEntry: () => entry,
  })

  it('splits a drop into folders, zips and loose files', async () => {
    const zip = new File(['PK'], 'thesis.zip', { type: 'application/zip' })
    const tex = new File(['x'], 'notes.tex')
    const dt = {
      types: ['Files'],
      items: [item(null, entryTree('paper', { 'main.tex': 'x' })), item(zip, { name: 'thesis.zip', isFile: true, isDirectory: false }, 'application/zip'), item(tex, { name: 'notes.tex', isFile: true, isDirectory: false })],
    }
    expect(isFileDrag(dt)).toBe(true)
    expect(isFileDrag({ types: ['application/x-cloudleaf-projects', 'text/uri-list'] })).toBe(false)
    expect(dragCarriesZip(dt)).toBe(true)
    const sources = await resolveDropSources(snapshotDataTransfer(dt))
    expect(sources.map(s => [s.kind, s.name])).toEqual([
      ['folder', 'paper'],
      ['zip', 'thesis.zip'],
      ['file', 'notes.tex'],
    ])
  })

  it('falls back to dataTransfer.files without items', async () => {
    const sources = await resolveDropSources(snapshotDataTransfer({ files: [new File(['x'], 'a.ZIP'), new File(['y'], 'b.bib')] }))
    expect(sources.map(s => s.kind)).toEqual(['zip', 'file'])
  })

  it('groups <input webkitdirectory> files by their top folder', () => {
    const f = (rel: string) => {
      const file = new File(['x'], rel.split('/').pop()!)
      Object.defineProperty(file, 'webkitRelativePath', { value: rel })
      return file
    }
    const sources = sourcesFromInputFiles([f('paper/main.tex'), f('paper/fig/a.png'), f('paper/.git/HEAD'), f('paper/main.aux'), new File(['x'], 'loose.tex')])
    expect(sources[0]).toMatchObject({ kind: 'folder', name: 'paper', ignored: ['.git/', 'main.aux'] })
    expect((sources[0] as any).files.map((x: any) => x.path)).toEqual(['fig/a.png', 'main.tex'])
    expect(sources[1]).toMatchObject({ kind: 'file', name: 'loose.tex' })
  })

  it('suggests a project name from the \\documentclass file', async () => {
    expect(await suggestProjectName([new File(['\\input{a}'], 'ch1.tex'), new File(['\\documentclass{book}'], 'thesis.tex')])).toBe('thesis')
    expect(await suggestProjectName([new File(['\\documentclass{book}'], 'main.tex')])).toBe('New project')
    expect(await suggestProjectName([new File(['x'], 'a.png')])).toBe('New project')
  })
})
