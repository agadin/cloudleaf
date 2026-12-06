import { describe, expect, it } from 'vitest'
import { approxTokens, excerptAround, extractMacros, extractPackages, trimContext } from '../../src/ai/shared'

const lines = (n: number, w = 10) => Array.from({ length: n }, (_, i) => `L${i}`.padEnd(w, 'x')).join('\n')

describe('trimContext', () => {
  it('keeps at most 40 lines before and 10 after', () => {
    const t = trimContext(lines(100), lines(100))
    expect(t.prefix.split('\n')).toHaveLength(40)
    expect(t.prefix.endsWith('L99'.padEnd(10, 'x'))).toBe(true)
    expect(t.suffix.split('\n')).toHaveLength(10)
    expect(t.suffix.startsWith('L0')).toBe(true)
  })
  it('stays within the ~1.5k token budget with huge lines', () => {
    const t = trimContext(lines(40, 2000), lines(10, 2000), Array(100).fill('\\newcommand{\\x}{y}').join('\n'))
    expect(t.tokens).toBeLessThanOrEqual(1500)
    expect(t.prefix.length).toBeGreaterThan(0)
    expect(t.suffix.length).toBeGreaterThan(0)
  })
  it('gives unused suffix/macro budget to the prefix', () => {
    const t = trimContext(lines(40, 400), '', '')
    expect(approxTokens(t.prefix)).toBeGreaterThan(1100)
  })
  it('small inputs pass through untouched', () => {
    const t = trimContext('a\nb', 'c', ['\\def\\x{1}'])
    expect(t).toMatchObject({ prefix: 'a\nb', suffix: 'c', macros: '\\def\\x{1}' })
  })
})

describe('extractors', () => {
  const doc = [
    '\\documentclass{article}',
    '\\usepackage[utf8]{inputenc}',
    '\\usepackage{amsmath, amssymb}',
    '\\newcommand{\\R}{\\mathbb{R}} % reals',
    '\\DeclareMathOperator{\\Tr}{Tr}',
    '\\newcommand{\\R}{\\mathbb{R}} % reals',
    '\\def\\eps{\\varepsilon}',
    'Text \\newcommand inline is not a def line',
  ].join('\n')
  it('macros: def lines only, comments stripped, deduped', () => {
    expect(extractMacros(doc)).toEqual(['\\newcommand{\\R}{\\mathbb{R}}', '\\DeclareMathOperator{\\Tr}{Tr}', '\\def\\eps{\\varepsilon}'])
  })
  it('packages', () => {
    expect(extractPackages(doc)).toEqual(['inputenc', 'amsmath', 'amssymb'])
  })
  it('excerptAround clamps to the document', () => {
    const doc = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`)
    expect(excerptAround(doc, 3, 20, 10)).toMatchObject({ startLine: 1 })
    const e = excerptAround(doc, 30, 20, 10)
    expect(e.startLine).toBe(10)
    expect(e.lines[0]).toBe('line 10')
    expect(e.lines.at(-1)).toBe('line 40')
  })
})
