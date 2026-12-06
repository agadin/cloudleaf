/**
 * Regex/scan based LaTeX context detector (pure TS, no CodeMirror deps).
 * Used for the "Code & math only" inline mode. The CodeMirror extension first
 * asks the Overleaf lezer tree (see ../tree-context.ts) and falls back to / ORs with this.
 */
import type { AiInlineMode, ContextKind } from './protocol'

export interface DetectedContext {
  kind: ContextKind
  /** Innermost environment name, if any. */
  env?: string
  /** True for everything except prose. */
  isCode: boolean
}

const MATH_ENVS = new Set([
  'equation', 'align', 'aligned', 'alignat', 'alignedat', 'gather', 'gathered', 'multline', 'flalign',
  'eqnarray', 'math', 'displaymath', 'split', 'cases', 'dcases', 'rcases', 'matrix', 'pmatrix', 'bmatrix',
  'Bmatrix', 'vmatrix', 'Vmatrix', 'smallmatrix', 'subarray', 'empheq', 'IEEEeqnarray', 'dmath', 'dgroup',
])
const TABULAR_ENVS = new Set([
  'tabular', 'tabularx', 'tabulary', 'longtable', 'array', 'tblr', 'longtblr', 'talltblr', 'supertabular',
  'xtabular', 'NiceTabular', 'NiceArray', 'tabu', 'longtabu',
])
const TIKZ_ENVS = new Set([
  'tikzpicture', 'tikzcd', 'pgfpicture', 'axis', 'semilogxaxis', 'semilogyaxis', 'loglogaxis', 'polaraxis',
  'groupplot', 'circuitikz', 'forest', 'scope', 'pgfonlayer', 'picture',
])
const CODE_ENVS = new Set(['lstlisting', 'minted', 'verbatim', 'Verbatim', 'algorithmic', 'algorithmic*', 'algorithm2e', 'pythoncode'])

const MACRO_DEF_RE =
  /\\(?:(?:re)?newcommand\*?|providecommand\*?|(?:New|Renew|Provide|Declare)DocumentCommand|(?:re)?newenvironment|NewDocumentEnvironment|DeclareMathOperator\*?|DeclarePairedDelimiter|newtheorem|[gex]?def|let|newcolumntype|tikzset|pgfplotsset|tikzstyle|definecolor|newlength|setlength)(?![a-zA-Z])/g

/** Normalise an environment name: strip trailing star. */
export function baseEnvName(name: string): string {
  return name.replace(/\*$/, '')
}

export function classifyEnv(name: string): ContextKind | null {
  const base = baseEnvName(name)
  if (MATH_ENVS.has(base) || MATH_ENVS.has(name)) return 'math'
  if (TABULAR_ENVS.has(base)) return 'tabular'
  if (TIKZ_ENVS.has(base)) return 'tikz'
  if (CODE_ENVS.has(name) || CODE_ENVS.has(base)) return 'code'
  return null
}

/** Remove a trailing unescaped % comment from a line. */
function stripComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') {
      i++
      continue
    }
    if (line[i] === '%') return line.slice(0, i)
  }
  return line
}

/** True if `pos` (offset into `before`) is inside a % comment on its line. */
function cursorInComment(before: string): boolean {
  const lineStart = before.lastIndexOf('\n') + 1
  const line = before.slice(lineStart)
  return stripComment(line).length !== line.length
}

interface ScanState {
  envStack: string[]
  /** Active inline/display math delimiter, if any. */
  math: null | '$' | '$$' | '\\(' | '\\['
}

/** Scan text before the cursor, tracking \begin/\end and math delimiters. */
export function scanBefore(before: string): ScanState {
  const state: ScanState = { envStack: [], math: null }
  const lines = before.split('\n')
  for (let li = 0; li < lines.length; li++) {
    const isLast = li === lines.length - 1
    const line = stripComment(lines[li])
    // paragraph break ends $-math (TeX would error anyway)
    if (!isLast && line.trim() === '' && (state.math === '$' || state.math === '$$')) {
      state.math = null
    }
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (ch === '\\') {
        const rest = line.slice(i)
        let m: RegExpMatchArray | null
        if ((m = rest.match(/^\\begin\s*\{([^}]*)\}/))) {
          state.envStack.push(m[1].trim())
          i += m[0].length - 1
          continue
        }
        if ((m = rest.match(/^\\end\s*\{([^}]*)\}/))) {
          const name = m[1].trim()
          const idx = state.envStack.lastIndexOf(name)
          if (idx >= 0) state.envStack.length = idx
          i += m[0].length - 1
          continue
        }
        const next = line[i + 1]
        if (next === '(' && state.math === null) state.math = '\\('
        else if (next === ')' && state.math === '\\(') state.math = null
        else if (next === '[' && state.math === null) state.math = '\\['
        else if (next === ']' && state.math === '\\[') state.math = null
        i++ // skip escaped char (\$, \%, \\ ...)
        continue
      }
      if (ch === '$') {
        const dbl = line[i + 1] === '$'
        if (dbl) {
          if (state.math === '$$') state.math = null
          else if (state.math === null) state.math = '$$'
          i++
        } else if (state.math === '$') state.math = null
        else if (state.math === null) state.math = '$'
      }
    }
  }
  return state
}

/** True when the cursor is inside the (unclosed) argument list of a macro definition, or on a definition line. */
export function inMacroDefinition(before: string): boolean {
  const lineStart = before.lastIndexOf('\n') + 1
  const currentLine = stripComment(before.slice(lineStart))
  MACRO_DEF_RE.lastIndex = 0
  if (MACRO_DEF_RE.test(currentLine)) return true
  // multi-line definition: last def command within the last ~2000 chars whose braces are still open
  const window = before.slice(-2000)
  let lastIdx = -1
  MACRO_DEF_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = MACRO_DEF_RE.exec(window))) lastIdx = m.index
  if (lastIdx < 0) return false
  let depth = 0
  const tail = window.slice(lastIdx)
  for (const line of tail.split('\n')) {
    const l = stripComment(line)
    for (let i = 0; i < l.length; i++) {
      if (l[i] === '\\') {
        i++
        continue
      }
      if (l[i] === '{') depth++
      else if (l[i] === '}') depth--
    }
  }
  return depth > 0
}

export interface DetectOptions {
  /** Absolute offset of the cursor in the full document and the offset of \begin{document} (-1 if none). */
  cursorOffset?: number
  beginDocumentOffset?: number
  /** Whether the full document contains \documentclass (for preamble detection). */
  hasDocumentclass?: boolean
}

/**
 * Classify the cursor context from the text before it (ideally the whole doc
 * up to the cursor, capped at ~20k chars by the caller).
 */
export function detectContext(before: string, opts: DetectOptions = {}): DetectedContext {
  if (cursorInComment(before)) return { kind: 'prose', isCode: false }

  // preamble: before \begin{document} in a file that has \documentclass
  if (opts.hasDocumentclass) {
    const beginDoc = opts.beginDocumentOffset ?? -1
    const cursor = opts.cursorOffset ?? before.length
    if (beginDoc < 0 || cursor <= beginDoc) {
      return { kind: inMacroDefinition(before) ? 'macro-def' : 'preamble', isCode: true }
    }
  }

  if (inMacroDefinition(before)) return { kind: 'macro-def', isCode: true }

  const st = scanBefore(before)
  const innermost = st.envStack[st.envStack.length - 1]

  // An inline/display math delimiter is the most specific context.
  if (st.math) return { kind: 'math', env: innermost, isCode: true }

  // Walk the stack from innermost outwards; first classified env wins.
  for (let i = st.envStack.length - 1; i >= 0; i--) {
    const kind = classifyEnv(st.envStack[i])
    if (kind) return { kind, env: st.envStack[i], isCode: true }
  }
  return { kind: 'prose', env: innermost, isCode: false }
}

/** Should inline suggestions fire automatically for this mode/context? */
export function shouldAutoSuggest(mode: AiInlineMode, ctx: DetectedContext): boolean {
  if (mode === 'off') return false
  if (mode === 'everywhere') return true
  return ctx.isCode
}
