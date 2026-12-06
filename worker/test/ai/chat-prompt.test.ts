import { describe, expect, it } from 'vitest'
import {
  BUDGET,
  buildChatPrompt,
  buildOutline,
  chatTitle,
  extractFileRefs,
  numberLines,
  resolveRefs,
  trimHistory,
  windowAround,
} from '../../src/ai/chat-prompt'
import { approxTokens, CHAT_CURSOR_MARKER } from '../../src/ai/shared'
import { locateBlockRegion } from '../../../frontend/cloudleaf-modules/ai/shared/apply-block'
import { parseBlocks, parseInline, tokenizeLatex } from '../../../frontend/cloudleaf-modules/ai/shared/markdown'

describe('chat prompt building', () => {
  it('plain message without context is sent as-is after the system prompt', () => {
    const p = buildChatPrompt({ message: 'What is \\label?', history: [] })
    expect(p.messages.map(m => m.role)).toEqual(['system', 'user'])
    expect(p.messages[1].content).toBe('What is \\label?')
    expect(p.contextUsed).toEqual([])
    expect(p.messages[0].content).toMatch(/fenced code block with the language "latex"/)
  })

  it('wraps context blocks and the question; numbers current-file lines from startLine', () => {
    const p = buildChatPrompt({
      message: 'fix it',
      history: [],
      context: {
        file: { path: 'ch/a.tex', text: `x\ny${CHAT_CURSOR_MARKER}\nz`, startLine: 98, totalLines: 300 },
        selection: { path: 'ch/a.tex', text: 'y', fromLine: 99, toLine: 99 },
        errors: [{ file: 'ch/a.tex', line: 99, message: 'Missing $ inserted.', content: 'l.99 y_' }],
      },
    })
    const u = p.messages[1].content
    expect(u).toContain('<current_file path="ch/a.tex" lines="98-100 of 300">\n 98| x\n 99| y<<CURSOR>>\n100| z\n</current_file>')
    expect(u).toContain('<selection path="ch/a.tex" lines="99-99">\ny\n</selection>')
    expect(u).toContain('- ch/a.tex:99: Missing $ inserted.\n    l.99 y_')
    expect(u.endsWith('<question>\nfix it\n</question>')).toBe(true)
    expect(p.contextUsed).toEqual(['file:ch/a.tex', 'selection', 'errors:1'])
  })

  it('caps a huge current file to its budget, keeping the cursor window and correct line numbers', () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i + 1} ${'x'.repeat(30)}`)
    lines[3999] += CHAT_CURSOR_MARKER
    const p = buildChatPrompt({ message: 'q', history: [], context: { file: { path: 'big.tex', text: lines.join('\n'), startLine: 1 } } })
    const u = p.messages[1].content
    expect(approxTokens(u)).toBeLessThan(BUDGET.file + 200)
    expect(u).toContain(`4000| line 4000 ${'x'.repeat(30)}${CHAT_CURSOR_MARKER}`)
    const m = u.match(/lines="(\d+)-(\d+)"/)!
    const first = u.split('\n')[1]
    expect(first.startsWith(`${m[1]}| line ${m[1]} `)).toBe(true)
  })

  it('windowAround snaps to line boundaries and counts cut lines', () => {
    const text = 'aaaa\nbbbb\ncc<<CURSOR>>cc\ndddd\neeee'
    const w = windowAround(text, 22)
    expect(w.text).toContain('<<CURSOR>>')
    expect(text.split('\n').slice(w.cutBefore).join('\n').startsWith(w.text)).toBe(true)
  })

  it('history: budgeted newest-first, starts with a user turn, merges same-role runs', () => {
    const h = trimHistory(
      [
        { role: 'assistant', content: 'orphan' },
        { role: 'user', content: 'u1' },
        { role: 'user', content: 'u1 again' },
        { role: 'assistant', content: 'a1' },
      ],
      100,
    )
    expect(h).toEqual([
      { role: 'user', content: 'u1\n\nu1 again' },
      { role: 'assistant', content: 'a1' },
    ])
    const long = Array.from({ length: 50 }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', content: 'w'.repeat(1000) }))
    const t = trimHistory(long, 2000)
    expect(t.reduce((n, m) => n + approxTokens(m.content), 0)).toBeLessThanOrEqual(2000)
    expect(t[0].role).toBe('user')
  })

  it('a trailing unanswered user turn in history is not duplicated before the new question', () => {
    const p = buildChatPrompt({ message: 'again', history: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }, { role: 'user', content: 'lost' }] })
    expect(p.messages.map(m => [m.role, m.content])).toEqual([
      ['system', expect.any(String)],
      ['user', 'q'],
      ['assistant', 'a'],
      ['user', 'again'],
    ])
  })

  it('outline lists headings with line numbers and includes, ignoring commented lines', () => {
    const o = buildOutline([
      { path: 'main.tex', lines: ['\\documentclass{book}', '% \\chapter{Old}', '\\chapter{Intro}', '\\section*{Motivation}', '\\include{chap2}'] },
      { path: 'img.png', lines: [] },
    ])
    expect(o).toBe('main.tex (main document)\n  3: \\chapter{Intro}\n    4: \\section{Motivation}\n  5: \\include{chap2}')
  })

  it('file references: extraction and resolution', () => {
    expect(extractFileRefs('see @main.tex, and @"my file.tex" or @chapters/intro.tex. email a@b.com')).toEqual([
      'main.tex',
      'my file.tex',
      'chapters/intro.tex',
    ])
    expect(resolveRefs(['intro.tex', 'main.tex', 'x.tex'], ['main.tex', 'chapters/intro.tex'])).toEqual({
      found: ['chapters/intro.tex', 'main.tex'],
      missing: ['x.tex'],
    })
  })

  it('titles are one line and short', () => {
    expect(chatTitle('  hello\n world ')).toBe('hello world')
    expect(chatTitle('x'.repeat(100))).toHaveLength(58)
    expect(numberLines('a\nb', 9)).toBe(' 9| a\n10| b')
  })
})

describe('apply as diff: locateBlockRegion', () => {
  const doc = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section{Results}',
    'We measured the following.',
    '\\begin{itemize}',
    '  \\item speed',
    '  \\item accuracy',
    '\\end{itemize}',
    'Conclusion text.',
    '\\end{document}',
  ]
  it('finds a rewritten region anchored on unchanged first/last lines', () => {
    const block = ['\\begin{itemize}', '  \\item speed (m/s)', '  \\item accuracy', '  \\item recall', '\\end{itemize}']
    expect(locateBlockRegion(doc, block)).toEqual({ fromLine: 5, toLine: 8 })
  })
  it('handles a changed first line via later anchors', () => {
    const block = ['\\begin{enumerate}', '  \\item speed', '  \\item accuracy', '\\end{enumerate}']
    expect(locateBlockRegion(doc, block)).toEqual({ fromLine: 5, toLine: 8 })
  })
  it('returns null for brand-new text', () => {
    expect(locateBlockRegion(doc, ['\\begin{figure}', '\\includegraphics{x}', '\\end{figure}'])).toBeNull()
  })
  it('ignores blank edges and prefers the region nearest the cursor for duplicates', () => {
    const d = ['\\item a', '\\item b', 'x', 'y', 'z', '\\item a', '\\item b']
    expect(locateBlockRegion(d, ['', '\\item a', '\\item B', ''], 6)).toEqual({ fromLine: 6, toLine: 7 })
  })
})

describe('markdown parser (safe AST, no HTML)', () => {
  it('parses fences (incl. unclosed while streaming), lists, headings, paragraphs', () => {
    const b = parseBlocks('## Fix\nUse **align**:\n\n```latex\n\\begin{align}\na &= b\n```\n- one\n- two `x`\n\n1. first\n2. second\n\n```tex\n\\foo')
    expect(b.map(x => x.t)).toEqual(['heading', 'p', 'code', 'list', 'list', 'code'])
    expect(b[2]).toEqual({ t: 'code', lang: 'latex', text: '\\begin{align}\na &= b', closed: true })
    expect(b[5]).toMatchObject({ t: 'code', lang: 'tex', text: '\\foo', closed: false })
    expect((b[4] as { ordered: boolean }).ordered).toBe(true)
  })
  it('inline: code, bold, italic, math, links (only http/mailto), escapes; HTML stays text', () => {
    expect(parseInline('a `\\b` **c** *d* $x^2$ \\(y\\) [l](https://x.y) [bad](javascript:alert(1)) <img src=x>')).toEqual([
      { t: 'text', v: 'a ' },
      { t: 'code', v: '\\b' },
      { t: 'text', v: ' ' },
      { t: 'strong', c: [{ t: 'text', v: 'c' }] },
      { t: 'text', v: ' ' },
      { t: 'em', c: [{ t: 'text', v: 'd' }] },
      { t: 'text', v: ' ' },
      { t: 'math', v: 'x^2' },
      { t: 'text', v: ' ' },
      { t: 'math', v: 'y' },
      { t: 'text', v: ' ' },
      { t: 'link', href: 'https://x.y', c: [{ t: 'text', v: 'l' }] },
      { t: 'text', v: ' ' },
      { t: 'text', v: 'bad' },
      { t: 'text', v: ') <img src=x>' },
    ])
  })
  it('does not treat prices as math, and keeps snake_case words intact', () => {
    expect(parseInline('costs $5 and $6 for my_var_name')).toEqual([{ t: 'text', v: 'costs $5 and $6 for my_var_name' }])
  })
  it('fence info may name the target line range', () => {
    expect(parseBlocks('```latex lines=130-132\nx\n```')[0]).toEqual({ t: 'code', lang: 'latex', text: 'x', closed: true, lines: { from: 130, to: 132 } })
    expect(parseBlocks('```tex line: 7\nx\n```')[0]).toMatchObject({ lines: { from: 7, to: 7 } })
    expect(parseBlocks('```latex\nx\n```')[0]).not.toHaveProperty('lines')
  })
  it('display math blocks', () => {
    expect(parseBlocks('$$\nE=mc^2\n$$')).toEqual([{ t: 'math', text: 'E=mc^2' }])
    expect(parseBlocks('\\[ a+b \\]')).toEqual([{ t: 'math', text: 'a+b' }])
  })
  it('latex tokenizer', () => {
    expect(tokenizeLatex('\\textbf{x} % c\n\\%$')).toEqual([
      { k: 'cmd', v: '\\textbf' },
      { k: 'brace', v: '{' },
      { k: 'text', v: 'x' },
      { k: 'brace', v: '}' },
      { k: 'text', v: ' ' },
      { k: 'comment', v: '% c' },
      { k: 'text', v: '\n' },
      { k: 'cmd', v: '\\%' },
      { k: 'math', v: '$' },
    ])
  })
})
