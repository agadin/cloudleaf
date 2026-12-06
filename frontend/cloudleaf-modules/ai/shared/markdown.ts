/**
 * Tiny Markdown block/inline parser for chat answers (pure TS, unit-tested).
 * Produces a plain AST that the React renderer turns into elements — no HTML strings, so
 * model output can never inject markup. Supports what LLM answers use: fenced code, headings,
 * lists, blockquotes, rules, paragraphs, display math; inline code, bold, italic, links, $math$.
 */

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'math'; v: string }
  | { t: 'strong'; c: Inline[] }
  | { t: 'em'; c: Inline[] }
  | { t: 'link'; href: string; c: Inline[] }
  | { t: 'br' }

export type Block =
  | { t: 'code'; lang: string; text: string; closed: boolean; lines?: { from: number; to: number } }
  | { t: 'math'; text: string }
  | { t: 'heading'; level: number; c: Inline[] }
  | { t: 'list'; ordered: boolean; start: number; items: Inline[][] }
  | { t: 'quote'; c: Inline[] }
  | { t: 'hr' }
  | { t: 'p'; c: Inline[] }

// ```latex lines=12-18  (the info string may name the target line range of the current file)
const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)([^`]*)$/

export function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r/g, '').split('\n')
  const out: Block[] = []
  let para: string[] = []
  const flush = () => {
    if (para.length) out.push({ t: 'p', c: parseInline(para.join('\n')) })
    para = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = line.match(FENCE)
    if (fence) {
      flush()
      const marker = fence[1]
      const body: string[] = []
      let closed = false
      for (i++; i < lines.length; i++) {
        if (lines[i].trim().startsWith(marker[0].repeat(marker.length)) && lines[i].trim().replace(/[`~]/g, '') === '') {
          closed = true
          break
        }
        body.push(lines[i])
      }
      const block: Block = { t: 'code', lang: fence[2].toLowerCase(), text: body.join('\n'), closed }
      const range = fence[3].match(/\blines?\s*[=:]\s*(\d+)\s*(?:[-–]\s*(\d+))?/)
      if (range) {
        const from = parseInt(range[1], 10)
        const to = range[2] ? parseInt(range[2], 10) : from
        if (from >= 1 && to >= from) block.lines = { from, to }
      }
      out.push(block)
      continue
    }
    const trimmed = line.trim()
    if (trimmed === '$$' || trimmed === '\\[') {
      flush()
      const close = trimmed === '$$' ? '$$' : '\\]'
      const body: string[] = []
      for (i++; i < lines.length && lines[i].trim() !== close; i++) body.push(lines[i])
      out.push({ t: 'math', text: body.join('\n') })
      continue
    }
    if (/^\$\$.+\$\$$/.test(trimmed) || /^\\\[.+\\\]$/.test(trimmed)) {
      flush()
      out.push({ t: 'math', text: trimmed.slice(2, -2).trim() })
      continue
    }
    if (!trimmed) {
      flush()
      continue
    }
    const h = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/)
    if (h) {
      flush()
      out.push({ t: 'heading', level: h[1].length, c: parseInline(h[2]) })
      continue
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush()
      out.push({ t: 'hr' })
      continue
    }
    const li = line.match(/^\s{0,3}([-*+]|\d{1,3}[.)])\s+(.*)$/)
    if (li) {
      flush()
      const ordered = /\d/.test(li[1])
      const items: Inline[][] = []
      let cur = [li[2]]
      for (i++; i < lines.length; i++) {
        const m = lines[i].match(/^\s{0,3}([-*+]|\d{1,3}[.)])\s+(.*)$/)
        if (m && /\d/.test(m[1]) === ordered) {
          items.push(parseInline(cur.join('\n')))
          cur = [m[2]]
        } else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && !FENCE.test(lines[i])) {
          cur.push(lines[i].trim()) // continuation / nested line (flattened)
        } else break
      }
      items.push(parseInline(cur.join('\n')))
      i--
      out.push({ t: 'list', ordered, start: ordered ? parseInt(li[1], 10) || 1 : 1, items })
      continue
    }
    const q = line.match(/^\s{0,3}>\s?(.*)$/)
    if (q) {
      flush()
      const body = [q[1]]
      for (i++; i < lines.length; i++) {
        const m = lines[i].match(/^\s{0,3}>\s?(.*)$/)
        if (!m) break
        body.push(m[1])
      }
      i--
      out.push({ t: 'quote', c: parseInline(body.join('\n')) })
      continue
    }
    para.push(line)
  }
  flush()
  return out
}

const SAFE_HREF = /^(https?:\/\/|mailto:)/i

export function parseInline(src: string): Inline[] {
  const out: Inline[] = []
  let text = ''
  const pushText = () => {
    if (text) out.push({ t: 'text', v: text })
    text = ''
  }
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    const rest = src.slice(i)
    if (rest.startsWith('\\(')) {
      const end = src.indexOf('\\)', i + 2)
      if (end > 0) {
        pushText()
        out.push({ t: 'math', v: src.slice(i + 2, end) })
        i = end + 2
        continue
      }
    }
    if (ch === '\\' && i + 1 < src.length && /[\\`*_[\]()#+\-.!$]/.test(src[i + 1]) && !/^\\[a-zA-Z]/.test(rest)) {
      text += src[i + 1]
      i += 2
      continue
    }
    if (ch === '`') {
      const ticks = rest.match(/^`+/)![0]
      const end = src.indexOf(ticks, i + ticks.length)
      if (end > 0) {
        pushText()
        out.push({ t: 'code', v: src.slice(i + ticks.length, end).replace(/^ (.*) $/, '$1') })
        i = end + ticks.length
        continue
      }
    }
    if (ch === '$' && src[i + 1] !== '$') {
      // inline math: $…$ on one line, not "$5 and $6"
      const m = rest.match(/^\$([^$\n]*?[^\s$\\])\$(?![\d])/)
      if (m && !/^\s/.test(m[1])) {
        pushText()
        out.push({ t: 'math', v: m[1] })
        i += m[0].length
        continue
      }
    }
    if (rest.startsWith('**') || rest.startsWith('__')) {
      const mark = rest.slice(0, 2)
      const end = src.indexOf(mark, i + 2)
      if (end > i + 2) {
        pushText()
        out.push({ t: 'strong', c: parseInline(src.slice(i + 2, end)) })
        i = end + 2
        continue
      }
    }
    if ((ch === '*' || ch === '_') && src[i + 1] && !/\s/.test(src[i + 1])) {
      const prev = i > 0 ? src[i - 1] : ' '
      if (ch === '*' || !/\w/.test(prev)) {
        let end = i + 1
        while ((end = src.indexOf(ch, end)) > 0 && (/\s/.test(src[end - 1]) || (ch === '_' && /\w/.test(src[end + 1] ?? '')))) end++
        if (end > i + 1) {
          pushText()
          out.push({ t: 'em', c: parseInline(src.slice(i + 1, end)) })
          i = end + 1
          continue
        }
      }
    }
    if (ch === '[') {
      const m = rest.match(/^\[([^\]\n]+)\]\(([^)\s]+)\)/)
      if (m) {
        pushText()
        if (SAFE_HREF.test(m[2])) out.push({ t: 'link', href: m[2], c: parseInline(m[1]) })
        else out.push(...parseInline(m[1]))
        i += m[0].length
        continue
      }
    }
    if (ch === '\n') {
      if (/ {2}$/.test(text)) {
        text = text.replace(/ +$/, '')
        pushText()
        out.push({ t: 'br' })
      } else text += ' '
      i++
      continue
    }
    text += ch
    i++
  }
  pushText()
  return out
}

/** Split LaTeX source into tokens for light syntax colouring. */
export type LatexToken = { k: 'cmd' | 'comment' | 'brace' | 'math' | 'text'; v: string }

export function tokenizeLatex(src: string): LatexToken[] {
  const out: LatexToken[] = []
  const re = /(%[^\n]*)|(\\(?:[a-zA-Z@]+\*?|.))|([{}[\]])|(\$\$?)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    if (m.index > last) out.push({ k: 'text', v: src.slice(last, m.index) })
    out.push({ k: m[1] ? 'comment' : m[2] ? 'cmd' : m[3] ? 'brace' : 'math', v: m[0] })
    last = re.lastIndex
  }
  if (last < src.length) out.push({ k: 'text', v: src.slice(last) })
  return out
}
