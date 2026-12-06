/**
 * Post-processing of model output (pure TS). Models are told to return only the
 * replacement text, but small chat models still add fences, reasoning, or echo context.
 */

/** Remove <think>…</think> blocks. An unclosed <think> means the answer never started → ''. */
export function stripReasoning(text: string): string {
  let out = text.replace(/<think>[\s\S]*?<\/think>\s*/g, '')
  const open = out.indexOf('<think>')
  if (open >= 0) out = out.slice(0, open)
  // stray closing tag (some templates omit the opening one)
  const close = out.indexOf('</think>')
  if (close >= 0) out = out.slice(close + '</think>'.length).replace(/^\s*\n/, '')
  return out
}

/** If the text contains a fenced code block, return its body; otherwise the text unchanged. */
export function stripFences(text: string): string {
  const m = text.match(/```[a-zA-Z0-9_-]*[^\S\n]*\n([\s\S]*?)(?:\n?```|$)/)
  if (m) return m[1]
  return text
}

const WRAPPER_TAGS = /<\/?(?:completion|insert|insertion|replacement|output|answer|cursor|CURSOR|middle|fim_middle|before|after)>/g

export interface CleanInlineOptions {
  prefix: string
  suffix: string
  maxLines?: number
}

/** Clean an inline (ghost text) completion so it can be inserted verbatim at the cursor. */
export function cleanInlineCompletion(raw: string, opts: CleanInlineOptions): string {
  let text = stripFences(stripReasoning(raw)).replace(WRAPPER_TAGS, '').replace(/<\|[a-z_]+\|>/g, '')
  text = text.replace(/\r/g, '')
  if (!text.trim()) return ''

  // 1. Model echoed the current line before the cursor → strip it.
  const lineStart = opts.prefix.lastIndexOf('\n') + 1
  const currentLine = opts.prefix.slice(lineStart)
  const trimmedLine = currentLine.trimStart()
  if (trimmedLine.length >= 4) {
    const t = text.trimStart()
    if (t.startsWith(trimmedLine)) text = t.slice(trimmedLine.length)
  }
  // Echoed full prefix tail (several lines) → strip.
  const tail = opts.prefix.slice(-200)
  if (tail.length >= 20 && text.startsWith(tail)) text = text.slice(tail.length)

  // 2. Overlap with the text after the cursor (e.g. auto-closed braces).
  const suffixLine = opts.suffix.split('\n', 1)[0]
  if (suffixLine) {
    const max = Math.min(suffixLine.length, text.length)
    for (let k = max; k >= 1; k--) {
      const head = suffixLine.slice(0, k)
      if (text.endsWith(head) && (k >= 3 || /^[\s})\]$]+$/.test(head))) {
        text = text.slice(0, text.length - k)
        break
      }
    }
  }
  // Whole suffix repeated after the completion (model rewrote the rest) → cut there.
  const suffixHead = opts.suffix.trimStart().slice(0, 40)
  if (suffixHead.length >= 8) {
    const idx = text.indexOf(suffixHead)
    if (idx > 0) text = text.slice(0, idx)
  }

  // 3. "…b^2 \\end{align}" — the model closed a display environment on the current line.
  //    Put \end{env} on its own line, indented like its \begin (inline envs such as
  //    "\begin{pmatrix} … \end{pmatrix}" on one line are left alone).
  text = breakBeforeEnd(text, opts.prefix)

  // 4. Line cap; never end on dangling whitespace.
  const maxLines = opts.maxLines ?? 4
  const lines = text.split('\n')
  if (lines.length > maxLines) text = lines.slice(0, maxLines).join('\n')
  text = text.replace(/[ \t]+$/g, '').replace(/\n+$/, '')

  // don't duplicate a space the user already typed
  if (/[ \t]$/.test(opts.prefix) && /^[ \t]/.test(text)) text = text.replace(/^[ \t]+/, '')
  return text
}

function breakBeforeEnd(text: string, prefix: string): string {
  const firstNl = text.indexOf('\n')
  const firstLine = firstNl < 0 ? text : text.slice(0, firstNl)
  const m = firstLine.match(/^(.*\S)[ \t]*(\\end\{([a-zA-Z*]+)\})/)
  if (!m) return text
  const env = m[3]
  const currentLine = prefix.slice(prefix.lastIndexOf('\n') + 1) + m[1]
  if (currentLine.includes(`\\begin{${env}}`)) return text // opened on this very line → inline env
  // indentation of the matching \begin{env} line in the prefix
  const beginAt = prefix.lastIndexOf(`\\begin{${env}}`)
  if (beginAt < 0) return text
  const beginLine = prefix.slice(prefix.lastIndexOf('\n', beginAt) + 1, beginAt)
  const indent = beginLine.match(/^[ \t]*/)![0]
  return m[1] + '\n' + indent + text.slice(m[1].length).replace(/^[ \t]*/, '')
}

/** Clean a block replacement (command palette / fix-error). */
export function cleanBlockOutput(raw: string): string {
  let text = stripFences(stripReasoning(raw)).replace(/\r/g, '')
  text = text.replace(/<\/?(?:replacement|output|answer|selection|corrected)>/g, '')
  return text.replace(/^\n+/, '').replace(/\s+$/, '')
}

/**
 * Parse the fix-error answer format:
 *   EXPLANATION: one line
 *   ```latex
 *   corrected excerpt
 *   ```
 */
export function parseFixOutput(raw: string): { explanation: string; corrected: string } {
  const text = stripReasoning(raw).replace(/\r/g, '')
  const em = text.match(/EXPLANATION:\s*(.*)/i)
  let explanation = em ? em[1].trim() : ''
  const fence = text.match(/```[a-zA-Z0-9_-]*[^\S\n]*\n([\s\S]*?)(?:\n?```|$)/)
  let corrected: string
  if (fence) {
    corrected = fence[1]
    if (!explanation) explanation = text.slice(0, fence.index).trim().split('\n')[0] ?? ''
  } else {
    corrected = em ? text.slice((em.index ?? 0) + em[0].length).replace(/^\n/, '') : text
  }
  return { explanation: explanation.slice(0, 500), corrected: corrected.replace(/\s+$/, '') }
}
