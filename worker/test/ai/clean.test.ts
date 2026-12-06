import { describe, expect, it } from 'vitest'
import { applyLinePatch, cleanBlockOutput, cleanInlineCompletion, diffLines, minimalLinePatch, parseFixOutput, stripReasoning } from '../../src/ai/shared'

describe('cleanInlineCompletion', () => {
  const c = (raw: string, prefix: string, suffix = '') => cleanInlineCompletion(raw, { prefix, suffix })
  it('moves a same-line \\end{env} of a display environment onto its own line', () => {
    const prefix = '\\begin{align}\n  (a+b)^2 &= a^2 + 2ab + b^2 \\\\\n  (a-b)^2 &= '
    expect(c('a^2 - 2ab + b^2 \\end{align}', prefix)).toBe('a^2 - 2ab + b^2\n\\end{align}')
    expect(c('a \\end{align}', '  \\begin{align}\n    x &= ')).toBe('a\n  \\end{align}')
    // inline matrix opened on the same line stays inline
    expect(c('1 & 0 \\end{pmatrix}$', '$\\begin{pmatrix} ')).toBe('1 & 0 \\end{pmatrix}$')
    // already on its own line → untouched
    expect(c('b\n\\end{align}', prefix)).toBe('b\n\\end{align}')
  })
  it('strips fences, think blocks and tags', () => {
    expect(c('```latex\n\\alpha + \\beta\n```', '$')).toBe('\\alpha + \\beta')
    expect(c('<think>hmm</think>\\beta', '$')).toBe('\\beta')
    expect(c('<think>never finished', '$')).toBe('')
    expect(c('<completion>x^2</completion>', '$')).toBe('x^2')
  })
  it('removes an echoed current line', () => {
    expect(c('  a &= b + c \\\\', 'x\n  a &= b', '')).toBe(' + c \\\\')
  })
  it('removes overlap with auto-closed braces after the cursor', () => {
    expect(c('b}', '\\frac{a}{', '}')).toBe('b')
    expect(c('x^2$', 'value $', '$ is')).toBe('x^2')
  })
  it('does not strip a legit trailing letter that matches the suffix', () => {
    expect(c('foo a', 'x ', 'apple')).toBe('foo a')
  })
  it('caps lines and avoids doubled spaces', () => {
    expect(c('1\n2\n3\n4\n5\n6', '')).toBe('1\n2\n3\n4')
    expect(c(' word', 'some ')).toBe('word')
  })
  it('cuts where the model starts repeating the suffix', () => {
    expect(c('c \\\\\n\\end{align}\nMore text', 'a &= ', '\n\\end{align}\nMore text')).toBe('c \\\\')
  })
})

describe('block output', () => {
  it('cleanBlockOutput strips fences and reasoning', () => {
    expect(cleanBlockOutput('<think>x</think>```latex\n\\begin{align}\na\n\\end{align}\n```')).toBe('\\begin{align}\na\n\\end{align}')
    expect(stripReasoning('</think>\nanswer')).toBe('answer')
  })
  it('parseFixOutput', () => {
    const r = parseFixOutput('EXPLANATION: Missing closing brace.\n```latex\n\\textbf{a}\nb\n```')
    expect(r).toEqual({ explanation: 'Missing closing brace.', corrected: '\\textbf{a}\nb' })
    expect(parseFixOutput('EXPLANATION: x\nline1\nline2').corrected).toBe('line1\nline2')
  })
})

describe('diff + patch', () => {
  it('minimalLinePatch finds the single changed hunk in document coordinates', () => {
    const p = minimalLinePatch(['a', 'b', 'c', 'd'], ['a', 'B', 'c', 'd'], 10)
    expect(p).toEqual({ fromLine: 11, toLine: 11, newLines: ['B'] })
    expect(minimalLinePatch(['a'], ['a'], 1)).toBeNull()
    expect(minimalLinePatch(['a', 'c'], ['a', 'b', 'c'], 1)).toEqual({ fromLine: 2, toLine: 1, newLines: ['b'] })
  })
  it('applyLinePatch round-trips', () => {
    const doc = ['x', 'a', 'b', 'c', 'y']
    const p = minimalLinePatch(['a', 'b', 'c'], ['a', 'b2', 'b3', 'c'], 2)!
    expect(applyLinePatch(doc, p)).toEqual(['x', 'a', 'b2', 'b3', 'c', 'y'])
    expect(applyLinePatch(['a', 'c'], { fromLine: 2, toLine: 1, newLines: ['b'] })).toEqual(['a', 'b', 'c'])
  })
  it('diffLines marks adds/removes', () => {
    const ops = diffLines(['a', 'b', 'c'], ['a', 'x', 'c'])
    expect(ops.map(o => o.type)).toEqual(['equal', 'remove', 'add', 'equal'])
  })
})
