/**
 * Context extraction & trimming for cheap prompts (pure TS; used by client and re-applied by the Worker).
 * Budget: ~40 lines before / 10 after the cursor + user macros, <= ~1.5k tokens total.
 */

export const DEFAULT_LINES_BEFORE = 40
export const DEFAULT_LINES_AFTER = 10
export const DEFAULT_MAX_TOKENS = 1500
const CHARS_PER_TOKEN = 3.2

export function approxTokens(text: string): number {
  return text ? Math.ceil(text.length / CHARS_PER_TOKEN) : 0
}
function charsFor(tokens: number): number {
  return Math.max(0, Math.floor(tokens * CHARS_PER_TOKEN))
}

const MACRO_LINE_RE =
  /^\s*\\(?:(?:re)?newcommand\*?|providecommand\*?|(?:New|Renew|Provide|Declare)DocumentCommand|DeclareMathOperator\*?|DeclarePairedDelimiter|(?:re)?newenvironment|newtheorem|[gex]?def|let|newcolumntype)(?![a-zA-Z])/

/** User macro definitions (one line each, comments stripped, deduped, capped). */
export function extractMacros(docText: string, maxLines = 60): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of docText.split('\n')) {
    if (!MACRO_LINE_RE.test(raw)) continue
    const line = raw.replace(/(^|[^\\])%.*$/, '$1').trim()
    if (!line || seen.has(line)) continue
    seen.add(line)
    out.push(line.length > 240 ? line.slice(0, 240) : line)
    if (out.length >= maxLines) break
  }
  return out
}

/** Package names from \usepackage / \RequirePackage. */
export function extractPackages(docText: string): string[] {
  const out = new Set<string>()
  const re = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(docText))) {
    for (const p of m[1].split(',')) {
      const name = p.trim()
      if (name) out.add(name)
    }
  }
  return [...out].slice(0, 80)
}

/** Keep the last `maxLines` lines and at most `maxChars` characters (cut at a line boundary when possible). */
export function tailLines(text: string, maxLines: number, maxChars: number): string {
  if (maxChars <= 0 || maxLines <= 0) return ''
  const lines = text.split('\n')
  let kept = lines.slice(-maxLines).join('\n')
  if (kept.length <= maxChars) return kept
  const cut = kept.slice(kept.length - maxChars)
  const nl = cut.indexOf('\n')
  // drop the partial first line unless that would drop everything
  kept = nl >= 0 && nl < cut.length - 1 ? cut.slice(nl + 1) : cut
  return kept
}

/** Keep the first `maxLines` lines and at most `maxChars` characters. */
export function headLines(text: string, maxLines: number, maxChars: number): string {
  if (maxChars <= 0 || maxLines <= 0) return ''
  const lines = text.split('\n')
  let kept = lines.slice(0, maxLines).join('\n')
  if (kept.length <= maxChars) return kept
  const cut = kept.slice(0, maxChars)
  const nl = cut.lastIndexOf('\n')
  kept = nl > 0 ? cut.slice(0, nl) : cut
  return kept
}

export interface TrimOptions {
  linesBefore?: number
  linesAfter?: number
  maxTokens?: number
}

export interface TrimmedContext {
  prefix: string
  suffix: string
  macros: string
  tokens: number
}

/**
 * Trim prefix/suffix/macros into the token budget.
 * Allocation: suffix <= 20%, macros <= 20%, prefix gets the rest (and anything unused).
 */
export function trimContext(prefix: string, suffix: string, macros: string | string[] = '', opts: TrimOptions = {}): TrimmedContext {
  const linesBefore = opts.linesBefore ?? DEFAULT_LINES_BEFORE
  const linesAfter = opts.linesAfter ?? DEFAULT_LINES_AFTER
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS
  const macroText = Array.isArray(macros) ? macros.join('\n') : macros

  const sfx = headLines(suffix, linesAfter, charsFor(maxTokens * 0.2))
  const mac = headLines(macroText, 60, charsFor(maxTokens * 0.2))
  const remaining = maxTokens - approxTokens(sfx) - approxTokens(mac)
  const pfx = tailLines(prefix, linesBefore, charsFor(remaining))
  return { prefix: pfx, suffix: sfx, macros: mac, tokens: approxTokens(pfx) + approxTokens(sfx) + approxTokens(mac) }
}

/** Slice `lines` around a 1-based line number: `before` lines above, `after` lines below. */
export function excerptAround(lines: string[], line: number, before = 20, after = 10): { startLine: number; lines: string[] } {
  const idx = Math.min(Math.max(1, line), Math.max(1, lines.length)) - 1
  const start = Math.max(0, idx - before)
  const end = Math.min(lines.length, idx + after + 1)
  return { startLine: start + 1, lines: lines.slice(start, end) }
}
