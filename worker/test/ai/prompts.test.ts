import { describe, expect, it } from 'vitest'
import { buildCommandPrompt, buildFixErrorPrompt, buildInlinePrompt, INLINE_MAX_TOKENS, stripLineNumbers } from '../../src/ai/prompts'
import { buildModelInput } from '../../src/ai/ai-client'
import { approxTokens } from '../../src/ai/shared'

describe('buildInlinePrompt', () => {
  it('FIM-style before/after tags, context hint, macros, max 64 tokens', () => {
    const p = buildInlinePrompt({
      prefix: '\\begin{align}\n  a &= ',
      suffix: '\n\\end{align}',
      macros: '\\newcommand{\\R}{\\mathbb{R}}',
      contextKind: 'math',
      env: 'align',
      mode: 'code-math',
    })
    expect(p.maxTokens).toBe(INLINE_MAX_TOKENS)
    expect(p.maxTokens).toBeLessThanOrEqual(64)
    const user = p.messages[1].content
    expect(user).toContain('<before>\\begin{align}\n  a &= </before><after>\n\\end{align}</after>')
    expect(user).toContain('\\begin{align} — math mode')
    expect(user).toContain('User macros:\n\\newcommand{\\R}{\\mathbb{R}}')
    expect(p.messages[0].content).toMatch(/ONLY the text to insert/)
  })
  it('caps the prompt at ~1.5k context tokens even for huge input', () => {
    const big = Array.from({ length: 500 }, () => 'x'.repeat(300)).join('\n')
    const p = buildInlinePrompt({ prefix: big, suffix: big, macros: big, mode: 'everywhere' })
    expect(p.promptTokens).toBeLessThan(1500 + 300) // context budget + system prompt
  })
})

describe('buildCommandPrompt', () => {
  it('table preset adapts to booktabs and keeps strict output instruction', () => {
    const p = buildCommandPrompt({ preset: 'table', selection: 'a,b\n1,2', before: 'x', after: 'y', packages: ['booktabs'] })
    const user = p.messages[1].content
    expect(user).toContain('\\toprule')
    expect(user).toContain('<selection>\na,b\n1,2\n</selection>')
    expect(user).toContain('Output only the replacement for <selection>.')
    expect(p.messages[0].content).toMatch(/ONLY the LaTeX/)
    const p2 = buildCommandPrompt({ preset: 'table', selection: 'a', before: '', after: '' })
    expect(p2.messages[1].content).toContain('\\hline')
  })
  it('free-form instruction with empty selection = insertion', () => {
    const p = buildCommandPrompt({ preset: 'free', instruction: 'add a 2x2 identity matrix', selection: '', before: 'a', after: 'b' })
    expect(p.messages[1].content).toContain('Instruction: add a 2x2 identity matrix')
    expect(p.messages[1].content).toContain('insert new text at the cursor')
  })
  it('max tokens scale with selection size and are capped', () => {
    expect(buildCommandPrompt({ preset: 'fix', selection: 'x', before: '', after: '' }).maxTokens).toBe(512)
    expect(buildCommandPrompt({ preset: 'fix', selection: 'x'.repeat(50_000), before: '', after: '' }).maxTokens).toBe(4096)
  })
})

describe('buildFixErrorPrompt', () => {
  it('numbers excerpt lines and includes the error', () => {
    const p = buildFixErrorPrompt({
      error: { message: 'Undefined control sequence.', line: 11, file: 'main.tex', content: 'l.11 \\foo' },
      excerpt: { startLine: 9, lines: ['a', 'b', '\\foo', 'd'] },
    })
    const user = p.messages[1].content
    expect(user).toContain('Error: Undefined control sequence.')
    expect(user).toContain(' 9| a\n10| b\n11| \\foo\n12| d')
    expect(p.messages[0].content).toContain('EXPLANATION:')
  })
  it('stripLineNumbers removes copied gutters only when most lines have them', () => {
    expect(stripLineNumbers([' 9| a', '10| b'])).toEqual(['a', 'b'])
    expect(stripLineNumbers(['a', '10| b', 'c'])).toEqual(['a', '10| b', 'c'])
  })
})

describe('buildModelInput', () => {
  const msgs = [{ role: 'user' as const, content: 'hi' }]
  it('deepseek: max_completion_tokens + reasoning_effort', () => {
    const i = buildModelInput('@cf/deepseek-ai/deepseek-v4.1-flash-1017', msgs, { maxTokens: 100, reasoningEffort: 'low' })
    expect(i).toMatchObject({ max_completion_tokens: 100, reasoning_effort: 'low' })
    expect(i.max_tokens).toBeUndefined()
  })
  it('glm: max_tokens and thinking disabled', () => {
    const i = buildModelInput('@cf/zai-org/glm-4.7-flash', msgs, { maxTokens: 64 }, true)
    expect(i).toMatchObject({ max_tokens: 64, chat_template_kwargs: { enable_thinking: false }, stream: true, stream_options: { include_usage: true } })
  })
  it('approxTokens is conservative for LaTeX', () => {
    expect(approxTokens('\\frac{a}{b}')).toBe(4)
  })
})
