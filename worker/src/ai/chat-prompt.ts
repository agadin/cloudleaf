/**
 * Prompt building for the AI chat panel (pure; unit-tested).
 * Every context block has its own token budget so a huge project can never blow up a request:
 *   current file ≤ 5k tokens around the cursor, selection ≤ 4k, outline ≤ 1k, errors ≤ 1.2k,
 *   @files ≤ 8k total (≤ 4k each), history ≤ 6k (newest first).
 */
import type { ChatContextPayload } from './shared'
import { approxTokens, CHAT_CURSOR_MARKER } from './shared'
import type { ChatMessage } from './prompts'

export const CHAT_MAX_OUTPUT_TOKENS = 4096
export const CHAT_MAX_MESSAGE_CHARS = 8000
export const BUDGET = {
  file: 5000,
  selection: 4000,
  outline: 1000,
  errors: 1200,
  filesTotal: 8000,
  filePerRef: 4000,
  history: 6000,
} as const
const CHARS_PER_TOKEN = 3.2
const chars = (tokens: number) => Math.floor(tokens * CHARS_PER_TOKEN)

export const CHAT_SYSTEM = [
  'You are Cloudleaf AI, a LaTeX writing assistant built into an Overleaf-style editor.',
  'The user is writing a LaTeX project; the context blocks below the conversation show parts of it.',
  `In <current_file>, ${CHAT_CURSOR_MARKER} marks the cursor position. Line numbers are given as "N| " gutters — never copy them into code.`,
  'Answer in concise Markdown. Explain briefly; do not repeat the context back.',
  'When you propose LaTeX, put it in a fenced code block with the language "latex". The user can insert a block at the cursor,',
  'replace the selection with it, or apply it as a diff to the file, so every block must be directly usable:',
  '- to change existing lines of <current_file>, give the complete corrected lines of one contiguous region (copy unchanged lines exactly, including indentation)',
  '  and name the region in the fence info using the gutter numbers, e.g. ```latex lines=130-132 (one block per region);',
  '- to add new text, give only the new text;',
  '- never put "..." placeholders, line numbers or unrelated commentary inside a code block.',
  'Use packages/macros the project already loads; if a new package is needed, say so explicitly.',
  'If you are unsure what the user means, ask a short clarifying question instead of guessing.',
].join('\n')

/** Keep a window of `maxChars` around `marker` (or the head of the text when there is no marker). Cuts at line boundaries. */
export function windowAround(text: string, maxChars: number, marker = CHAT_CURSOR_MARKER): { text: string; cutBefore: number; cutAfter: number } {
  if (text.length <= maxChars) return { text, cutBefore: 0, cutAfter: 0 }
  const at = text.indexOf(marker)
  let start: number
  if (at < 0) start = 0
  else start = Math.max(0, Math.min(at - Math.floor(maxChars * 0.65), text.length - maxChars))
  let end = Math.min(text.length, start + maxChars)
  // snap to line boundaries (never cutting the cursor line)
  if (start > 0) {
    const nl = text.indexOf('\n', start)
    if (nl >= 0 && nl < end) start = nl + 1
    if (at >= 0 && start > at) start = text.lastIndexOf('\n', at) + 1
  }
  if (end < text.length) {
    const nl = text.lastIndexOf('\n', end)
    if (nl > start) end = nl
    if (at >= 0 && end < at + marker.length) {
      const next = text.indexOf('\n', at + marker.length)
      end = next < 0 ? text.length : next
    }
  }
  const before = text.slice(0, start)
  const after = text.slice(end)
  const count = (s: string) => (s ? s.split('\n').length - (s.endsWith('\n') ? 1 : 0) : 0)
  return { text: text.slice(start, end), cutBefore: count(before), cutAfter: count(after) }
}

/** Prefix every line with its 1-based document number ("  12| "). */
export function numberLines(text: string, startLine: number): string {
  const lines = text.split('\n')
  const width = String(startLine + lines.length - 1).length
  return lines.map((l, i) => `${String(startLine + i).padStart(width, ' ')}| ${l}`).join('\n')
}

function clip(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars) + '\n[… truncated]'
}

const HEADING_RE = /^\s*\\(part|chapter|section|subsection|subsubsection)\*?\s*(?:\[[^\]]*\])?\s*\{(.*)\}/
const INCLUDE_RE = /\\(input|include|subfile)\s*\{([^}]+)\}/g
const LEVEL: Record<string, number> = { part: 0, chapter: 1, section: 2, subsection: 3, subsubsection: 4 }

/** Project outline: per .tex file, its headings (indented by level) and \input/\include references. */
export function buildOutline(docs: Array<{ path: string; lines: string[] }>, maxChars = chars(BUDGET.outline)): string {
  const out: string[] = []
  const sorted = [...docs].filter(d => /\.(tex|ltx|sty|cls|bib)$/i.test(d.path)).sort((a, b) => a.path.localeCompare(b.path))
  for (const d of sorted) {
    if (/\.bib$/i.test(d.path)) {
      const keys = d.lines.join('\n').match(/@\w+\s*\{\s*([^,\s]+)/g)?.length ?? 0
      out.push(`${d.path} (bibliography, ${keys} entries)`)
      continue
    }
    const items: string[] = []
    d.lines.forEach((line, i) => {
      const code = line.replace(/(^|[^\\])%.*$/, '$1')
      const m = code.match(HEADING_RE)
      if (m) items.push(`${'  '.repeat(LEVEL[m[1]] ?? 2)}${i + 1}: \\${m[1]}{${m[2].slice(0, 100)}}`)
      for (const inc of code.matchAll(INCLUDE_RE)) items.push(`  ${i + 1}: \\${inc[1]}{${inc[2]}}`)
    })
    const isMain = d.lines.some(l => /\\documentclass/.test(l))
    out.push(`${d.path}${isMain ? ' (main document)' : ''}${items.length ? '' : ' (no headings)'}`)
    out.push(...items)
  }
  return clip(out.join('\n'), maxChars)
}

export interface ChatPromptInput {
  message: string
  history: Array<{ role: 'user' | 'assistant'; content: string }>
  context?: ChatContextPayload
  /** Pre-built outline (server-side) when context.outline was requested. */
  outline?: string
  /** Referenced files resolved server-side. `missing` = names that matched nothing. */
  files?: Array<{ path: string; text: string }>
  missing?: string[]
}

export interface BuiltChatPrompt {
  messages: ChatMessage[]
  maxTokens: number
  promptTokens: number
  /** Human-readable labels of the context blocks that made it into the prompt. */
  contextUsed: string[]
}

/** Context blocks as one user-visible-to-model string. */
export function buildContextBlock(input: ChatPromptInput): { text: string; used: string[] } {
  const ctx = input.context ?? {}
  const parts: string[] = []
  const used: string[] = []

  if (ctx.file?.text) {
    // ~15% of the budget goes to the "NNNN| " gutters
    const w = windowAround(ctx.file.text, Math.floor(chars(BUDGET.file) * 0.85))
    const start = Math.max(1, Math.floor(ctx.file.startLine || 1)) + w.cutBefore
    const total = ctx.file.totalLines ? ` of ${ctx.file.totalLines}` : ''
    const end = start + w.text.split('\n').length - 1
    parts.push(`<current_file path="${ctx.file.path}" lines="${start}-${end}${total}">\n${numberLines(w.text, start)}\n</current_file>`)
    used.push(`file:${ctx.file.path}`)
  }
  if (ctx.selection?.text) {
    const sel = clip(ctx.selection.text, chars(BUDGET.selection))
    parts.push(
      `<selection path="${ctx.selection.path ?? ''}" lines="${ctx.selection.fromLine}-${ctx.selection.toLine}">\n${sel}\n</selection>`,
    )
    used.push('selection')
  }
  if (input.outline) {
    parts.push(`<project_outline>\n${input.outline}\n</project_outline>`)
    used.push('outline')
  }
  if (ctx.errors?.length) {
    const lines = ctx.errors.slice(0, 10).map(e => {
      const where = e.file ? `${e.file}${e.line ? `:${e.line}` : ''}: ` : ''
      const extra = e.content ? `\n    ${String(e.content).slice(0, 300).replace(/\n/g, '\n    ')}` : ''
      return `- ${where}${String(e.message).slice(0, 300)}${extra}`
    })
    parts.push(`<compile_errors>\n${clip(lines.join('\n'), chars(BUDGET.errors))}\n</compile_errors>`)
    used.push(`errors:${ctx.errors.length}`)
  }
  if (input.files?.length) {
    let left = chars(BUDGET.filesTotal)
    for (const f of input.files) {
      if (left <= 200) break
      const body = clip(f.text, Math.min(left, chars(BUDGET.filePerRef)))
      left -= body.length
      parts.push(`<file path="${f.path}">\n${body}\n</file>`)
      used.push(`@${f.path}`)
    }
  }
  if (input.missing?.length) parts.push(`(Referenced but not found in the project: ${input.missing.map(m => '@' + m).join(', ')})`)
  return { text: parts.join('\n\n'), used }
}

/** Newest-first history within the token budget, returned in chronological order. Never starts with an assistant turn. */
export function trimHistory(
  history: Array<{ role: 'user' | 'assistant'; content: string }>,
  maxTokens: number = BUDGET.history,
): ChatMessage[] {
  const out: ChatMessage[] = []
  let used = 0
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    if (!m.content) continue
    const t = approxTokens(m.content)
    if (used + t > maxTokens) {
      // keep a clipped version of the most recent message rather than nothing
      if (out.length === 0) out.unshift({ role: m.role, content: clip(m.content, chars(maxTokens)) })
      break
    }
    used += t
    out.unshift({ role: m.role, content: m.content })
  }
  while (out.length && out[0].role === 'assistant') out.shift()
  // merge consecutive same-role turns (e.g. a user turn whose answer failed)
  const merged: ChatMessage[] = []
  for (const m of out) {
    const last = merged[merged.length - 1]
    if (last && last.role === m.role) last.content += '\n\n' + m.content
    else merged.push({ ...m })
  }
  return merged
}

export function buildChatPrompt(input: ChatPromptInput): BuiltChatPrompt {
  const message = input.message.slice(0, CHAT_MAX_MESSAGE_CHARS)
  const history = trimHistory(input.history)
  // the latest turn must be the user's: drop a trailing user turn from history (it is merged below)
  const prior = history.length && history[history.length - 1].role === 'user' ? history.slice(0, -1) : history
  const { text: ctxText, used } = buildContextBlock(input)
  const userTurn = ctxText ? `${ctxText}\n\n<question>\n${message}\n</question>` : message
  const messages: ChatMessage[] = [{ role: 'system', content: CHAT_SYSTEM }, ...prior, { role: 'user', content: userTurn }]
  const promptTokens = messages.reduce((n, m) => n + approxTokens(m.content) + 4, 0)
  return { messages, maxTokens: CHAT_MAX_OUTPUT_TOKENS, promptTokens, contextUsed: used }
}

/** Short conversation title from the first user message. */
export function chatTitle(message: string): string {
  const oneLine = message.replace(/\s+/g, ' ').trim()
  return oneLine.length > 60 ? oneLine.slice(0, 57).trimEnd() + '…' : oneLine || 'New chat'
}

/** @references in a message: "@main.tex", "@chapters/intro.tex", "@\"my file.tex\"". */
export function extractFileRefs(message: string): string[] {
  const out = new Set<string>()
  for (const m of message.matchAll(/(?:^|[\s(])@(?:"([^"]+)"|([\w./-]+\.\w+|[\w-]+\/[\w./-]+))/g)) {
    const ref = (m[1] ?? m[2] ?? '').replace(/[.,;:]+$/, '')
    if (ref) out.add(ref)
  }
  return [...out].slice(0, 10)
}

/** Resolve references against project paths: exact path, then unique basename / suffix match. */
export function resolveRefs(refs: string[], paths: string[]): { found: string[]; missing: string[] } {
  const found: string[] = []
  const missing: string[] = []
  for (const raw of refs) {
    const ref = raw.replace(/^\/+/, '')
    if (paths.includes(ref)) {
      found.push(ref)
      continue
    }
    const cands = paths.filter(p => p === ref || p.endsWith('/' + ref) || p.split('/').pop() === ref)
    if (cands.length >= 1) found.push(cands.sort((a, b) => a.length - b.length)[0])
    else missing.push(raw)
  }
  return { found: [...new Set(found)], missing }
}
