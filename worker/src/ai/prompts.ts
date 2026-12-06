/**
 * Prompt builders tuned for LaTeX. All prompts enforce a strict output format
 * ("return only the replacement text") so the result can be inserted verbatim.
 */
import type { CommandRequest, CompleteRequest, ContextKind, FixErrorRequest } from './shared'
import { trimContext, approxTokens } from './shared'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface BuiltPrompt {
  messages: ChatMessage[]
  maxTokens: number
  /** Estimated prompt tokens (for budgeting/accounting when the model omits usage). */
  promptTokens: number
  /** The trimmed prefix/suffix that went into the prompt (used by the output cleaner). */
  prefix: string
  suffix: string
}

export const INLINE_MAX_TOKENS = 64
export const INLINE_CONTEXT_TOKENS = 1500
export const COMMAND_CONTEXT_TOKENS = 1200
export const MAX_SELECTION_CHARS = 24_000
export const MAX_FIX_EXCERPT_LINES = 80

const CONTEXT_DESCRIPTIONS: Record<ContextKind, string> = {
  math: 'math mode',
  tabular: 'a tabular/array environment (cells separated by &, rows end with \\\\)',
  tikz: 'a TikZ/PGF picture (statements end with ;)',
  preamble: 'the document preamble (package loading, settings, macro definitions)',
  'macro-def': 'a macro/environment definition',
  code: 'a code listing',
  prose: 'running text',
}

function describeContext(kind?: ContextKind, env?: string): string {
  if (!kind) return ''
  const where = CONTEXT_DESCRIPTIONS[kind] ?? kind
  return env ? `The cursor is inside \\begin{${env}} — ${where}.` : `The cursor is in ${where}.`
}

function packagesLine(packages?: string[]): string {
  if (!packages?.length) return ''
  return `Loaded packages: ${packages.slice(0, 40).join(', ')}`
}

const INLINE_SYSTEM = [
  'You are a LaTeX autocomplete engine inside an editor.',
  'You receive the text before the cursor in <before> and the text after the cursor in <after>.',
  'Reply with ONLY the text to insert at the cursor: no explanations, no markdown, no code fences, no tags,',
  'and never repeat text that is already in <before> or <after>.',
  'Prefer finishing the current line or construct (e.g. the rest of an equation, the next table row, a closing \\end{...}).',
  'Keep it short: at most 3 lines. Match the existing style, indentation and the user\'s macros.',
  'If no useful completion exists, reply with an empty message.',
].join('\n')

export function buildInlinePrompt(req: CompleteRequest): BuiltPrompt {
  const t = trimContext(req.prefix ?? '', req.suffix ?? '', req.macros ?? '', { maxTokens: INLINE_CONTEXT_TOKENS })
  const parts: string[] = []
  const ctx = describeContext(req.contextKind, req.env)
  if (ctx) parts.push(ctx)
  if (t.macros) parts.push(`User macros:\n${t.macros}`)
  parts.push(`<before>${t.prefix}</before><after>${t.suffix}</after>`)
  const user = parts.join('\n\n')
  const messages: ChatMessage[] = [
    { role: 'system', content: INLINE_SYSTEM },
    { role: 'user', content: user },
  ]
  return {
    messages,
    maxTokens: INLINE_MAX_TOKENS,
    promptTokens: approxTokens(INLINE_SYSTEM) + approxTokens(user),
    prefix: t.prefix,
    suffix: t.suffix,
  }
}

const PRESET_INSTRUCTIONS: Record<string, (hasSelection: boolean, packages: string[]) => string> = {
  table: (sel, pkgs) =>
    `${sel ? 'Convert the selected content into' : 'Insert at the cursor'} a LaTeX table: a table environment with \\centering, ` +
    'a tabular with a sensible column specification, and \\caption{...} and \\label{tab:...}. ' +
    (pkgs.includes('booktabs') ? 'Use \\toprule, \\midrule and \\bottomrule.' : 'Use \\hline for rules (booktabs is not loaded).') +
    (sel ? ' Keep every data value from the selection.' : ''),
  align: () =>
    'Convert the selected equation(s) into an amsmath align environment: use align* if the source is unnumbered ($$...$$, \\[...\\], equation*, $...$), ' +
    'otherwise align. Put & before the main relation symbol of each line, separate lines with \\\\, keep existing \\label commands, ' +
    'and remove the old math delimiters.',
  fix: () =>
    'Fix LaTeX errors, typos and bad practices in the selection with minimal changes (e.g. unbalanced braces, missing \\\\ or &, wrong environment names, ' +
    'straight quotes, ... instead of \\dots). Keep the meaning, wording and formatting otherwise unchanged.',
}

const COMMAND_SYSTEM = [
  'You are an expert LaTeX editor working inside an Overleaf-like editor.',
  'You receive surrounding context, the selected text (or a cursor position) and an instruction.',
  'Reply with ONLY the LaTeX that should replace the selection (or be inserted at the cursor).',
  'No explanations, no markdown, no code fences, no surrounding context.',
  'Use the user\'s macros where appropriate. Do not add \\documentclass, \\usepackage or \\begin{document} unless asked;',
  'if a package that is not loaded is required, add a single LaTeX comment line "% requires \\usepackage{...}" at the end.',
].join('\n')

export function buildCommandPrompt(req: CommandRequest): BuiltPrompt {
  const selection = (req.selection ?? '').slice(0, MAX_SELECTION_CHARS)
  const hasSelection = selection.trim().length > 0
  const packages = req.packages ?? []
  const preset = req.preset && req.preset !== 'free' ? PRESET_INSTRUCTIONS[req.preset] : undefined
  const instructionParts = [preset ? preset(hasSelection, packages) : '', (req.instruction ?? '').trim()].filter(Boolean)
  const instruction = instructionParts.join('\nAdditional instruction: ')

  const t = trimContext(req.before ?? '', req.after ?? '', req.macros ?? '', {
    maxTokens: COMMAND_CONTEXT_TOKENS,
    linesBefore: 30,
    linesAfter: 10,
  })
  const parts: string[] = []
  const pk = packagesLine(packages)
  if (pk) parts.push(pk)
  if (t.macros) parts.push(`User macros:\n${t.macros}`)
  parts.push(`<context_before>\n${t.prefix}\n</context_before>`)
  if (hasSelection) parts.push(`<selection>\n${selection}\n</selection>`)
  else parts.push('(No selection: insert new text at the cursor, which is between context_before and context_after.)')
  parts.push(`<context_after>\n${t.suffix}\n</context_after>`)
  parts.push(`Instruction: ${instruction || 'Improve the selection.'}`)
  parts.push(hasSelection ? 'Output only the replacement for <selection>.' : 'Output only the text to insert.')
  const user = parts.join('\n\n')
  const selTokens = approxTokens(selection)
  return {
    messages: [
      { role: 'system', content: COMMAND_SYSTEM },
      { role: 'user', content: user },
    ],
    maxTokens: Math.min(4096, Math.max(512, Math.ceil(selTokens * 2) + 256)),
    promptTokens: approxTokens(COMMAND_SYSTEM) + approxTokens(user),
    prefix: t.prefix,
    suffix: t.suffix,
  }
}

const FIX_SYSTEM = [
  'You fix LaTeX compile errors with minimal edits.',
  'You receive the compiler error and a numbered excerpt of the source around the error line.',
  'Respond in EXACTLY this format and nothing else:',
  'EXPLANATION: <one short sentence>',
  '```latex',
  '<the complete corrected excerpt, same line range, WITHOUT line numbers>',
  '```',
  'Keep every line you do not need to change byte-identical (same whitespace). Do not add or drop unrelated lines.',
  'If the fix belongs outside the excerpt (e.g. a missing \\usepackage in the preamble), return the excerpt unchanged and say what to add.',
].join('\n')

export function buildFixErrorPrompt(req: FixErrorRequest): BuiltPrompt {
  const lines = (req.excerpt?.lines ?? []).slice(0, MAX_FIX_EXCERPT_LINES).map(l => l.slice(0, 1000))
  const start = Math.max(1, Math.floor(req.excerpt?.startLine ?? 1))
  const width = String(start + lines.length).length
  const numbered = lines.map((l, i) => `${String(start + i).padStart(width, ' ')}| ${l}`).join('\n')
  const err = req.error ?? { message: '' }
  const errText = [
    `Error: ${String(err.message ?? '').slice(0, 500)}`,
    err.file ? `File: ${err.file}` : '',
    err.line ? `Line: ${err.line}` : '',
    err.content ? `Log context:\n${String(err.content).slice(0, 1200)}` : '',
  ]
    .filter(Boolean)
    .join('\n')
  const parts: string[] = [errText]
  const pk = packagesLine(req.packages)
  if (pk) parts.push(pk)
  const macros = (req.macros ?? '').slice(0, 1500)
  if (macros) parts.push(`User macros:\n${macros}`)
  parts.push(`Excerpt (lines ${start}-${start + lines.length - 1}):\n${numbered}`)
  const user = parts.join('\n\n')
  const excerptTokens = approxTokens(lines.join('\n'))
  return {
    messages: [
      { role: 'system', content: FIX_SYSTEM },
      { role: 'user', content: user },
    ],
    // corrected excerpt + explanation + headroom for "low" reasoning tokens
    maxTokens: Math.min(4096, Math.ceil(excerptTokens * 1.3) + 768),
    promptTokens: approxTokens(FIX_SYSTEM) + approxTokens(user),
    prefix: '',
    suffix: '',
  }
}

/** Remove "  12| " line-number gutters if the model copied them into its answer. */
export function stripLineNumbers(lines: string[]): string[] {
  const re = /^\s*\d+\| ?/
  const numberedCount = lines.filter(l => re.test(l)).length
  if (lines.length > 0 && numberedCount >= Math.ceil(lines.length * 0.8)) return lines.map(l => l.replace(re, ''))
  return lines
}
