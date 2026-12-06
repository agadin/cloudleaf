import { describe, expect, it } from 'vitest'
import { detectContext, shouldAutoSuggest, scanBefore, inMacroDefinition } from '../../../frontend/cloudleaf-modules/ai/shared/context-detector'

const doc = (s: string) => s.replace(/^\n/, '')

describe('detectContext: math', () => {
  it('inline $...$ is math, closed $...$ is prose', () => {
    expect(detectContext('The value $x^2 + ').kind).toBe('math')
    expect(detectContext('The value $x^2$ is ').kind).toBe('prose')
  })
  it('escaped \\$ does not open math', () => {
    expect(detectContext('It costs \\$5 and ').kind).toBe('prose')
  })
  it('\\( \\) and \\[ \\]', () => {
    expect(detectContext('see \\(a+').kind).toBe('math')
    expect(detectContext('see \\(a+b\\) and').kind).toBe('prose')
    expect(detectContext('\\[\n  \\int_0^1 ').kind).toBe('math')
    expect(detectContext('\\[ x \\]\nThen').kind).toBe('prose')
  })
  it('$$ display math', () => {
    expect(detectContext('$$\\sum_{i=1}^n ').kind).toBe('math')
    expect(detectContext('$$x$$ text').kind).toBe('prose')
  })
  it('align*/equation environments, including \\text inside', () => {
    const r = detectContext(doc(`
\\begin{align*}
  a &= b \\\\
  c &= `))
    expect(r).toMatchObject({ kind: 'math', env: 'align*', isCode: true })
    expect(detectContext('\\begin{equation}\n E = mc^2 \\text{where ').kind).toBe('math')
  })
  it('after \\end{align} we are back to prose', () => {
    expect(detectContext('\\begin{align}\n a=b\n\\end{align}\nNow the ').kind).toBe('prose')
  })
  it('paragraph break resets an unclosed $', () => {
    expect(detectContext('broken $x\n\nNew paragraph ').kind).toBe('prose')
  })
  it('$ inside a comment is ignored, and cursor in comment is prose', () => {
    expect(detectContext('% price $5\nText ').kind).toBe('prose')
    expect(detectContext('\\begin{align}\n a &= b % note ').kind).toBe('prose')
  })
})

describe('detectContext: code-like', () => {
  it('tabular / array', () => {
    expect(detectContext('\\begin{table}\n\\centering\n\\begin{tabular}{lcr}\n a & b & ')).toMatchObject({ kind: 'tabular', env: 'tabular' })
  })
  it('tikz inside figure', () => {
    expect(detectContext('\\begin{figure}\n\\begin{tikzpicture}\n \\draw (0,0) -- ')).toMatchObject({ kind: 'tikz', env: 'tikzpicture' })
  })
  it('preamble (before \\begin{document})', () => {
    const before = '\\documentclass{article}\n\\usepackage{amsmath}\n\\usepackage{'
    expect(detectContext(before, { hasDocumentclass: true, beginDocumentOffset: -1 }).kind).toBe('preamble')
    const full = '\\documentclass{article}\n\\begin{document}\nHello '
    expect(detectContext(full, { hasDocumentclass: true, beginDocumentOffset: full.indexOf('\\begin{document}'), cursorOffset: full.length }).kind).toBe('prose')
  })
  it('macro definitions (single and multi-line)', () => {
    expect(detectContext('Text\n\\newcommand{\\R}{\\mathbb').kind).toBe('macro-def')
    expect(detectContext('\\newcommand{\\foo}[1]{%\n  \\textbf{#1}').kind).toBe('macro-def')
    expect(detectContext('\\newcommand{\\foo}{bar}\nSome prose ').kind).toBe('prose')
    expect(inMacroDefinition('\\def\\x{')).toBe(true)
  })
  it('nested: prose env inside math-free document is prose', () => {
    expect(detectContext('\\begin{document}\n\\begin{itemize}\n\\item This is ').kind).toBe('prose')
  })
})

describe('scanBefore', () => {
  it('tracks the env stack with mismatched ends', () => {
    expect(scanBefore('\\begin{a}\\begin{b}\\end{b}').envStack).toEqual(['a'])
    expect(scanBefore('\\begin{a}\\begin{b}\\end{a}').envStack).toEqual([])
  })
})

describe('shouldAutoSuggest', () => {
  const math = { kind: 'math' as const, isCode: true }
  const prose = { kind: 'prose' as const, isCode: false }
  it('respects the three modes', () => {
    expect(shouldAutoSuggest('off', math)).toBe(false)
    expect(shouldAutoSuggest('code-math', math)).toBe(true)
    expect(shouldAutoSuggest('code-math', prose)).toBe(false)
    expect(shouldAutoSuggest('everywhere', prose)).toBe(true)
  })
})
