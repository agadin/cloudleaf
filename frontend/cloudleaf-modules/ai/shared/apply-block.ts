/**
 * "Apply as diff" for chat code blocks (pure TS, unit-tested in worker/test/ai).
 * The model is told to return complete corrected lines of one contiguous region; this finds that
 * region in the document by anchoring the block's first/last lines, so the diff preview can show
 * exactly which lines will change.
 */

export interface LineRange {
  /** 1-based, inclusive. */
  fromLine: number
  toLine: number
}

const norm = (s: string) => s.trim().replace(/\s+/g, ' ')

/** Drop leading/trailing blank lines of a code block. */
export function trimBlankEdges(lines: string[]): string[] {
  let a = 0
  let b = lines.length
  while (a < b && !lines[a].trim()) a++
  while (b > a && !lines[b - 1].trim()) b--
  return lines.slice(a, b)
}

function positions(docNorm: string[], line: string): number[] {
  const n = norm(line)
  if (!n || n.length < 2) return []
  const out: number[] = []
  for (let i = 0; i < docNorm.length; i++) if (docNorm[i] === n) out.push(i)
  return out
}

/** How many block lines (normalized, as a multiset) occur in doc[start..end]. */
function overlap(docNorm: string[], start: number, end: number, blockNorm: string[]): number {
  const counts = new Map<string, number>()
  for (let i = start; i <= end; i++) counts.set(docNorm[i], (counts.get(docNorm[i]) ?? 0) + 1)
  let hit = 0
  for (const b of blockNorm) {
    if (!b) continue
    const c = counts.get(b) ?? 0
    if (c > 0) {
      hit++
      counts.set(b, c - 1)
    }
  }
  return hit
}

/**
 * Locate the document region (1-based inclusive line range) that `blockLines` is a rewrite of.
 * Returns null when the block does not clearly correspond to existing text (e.g. brand-new text).
 * `hintLine` (the cursor line) breaks ties between equally good candidates.
 */
export function locateBlockRegion(docLines: string[], blockLinesRaw: string[], hintLine = 1): LineRange | null {
  const block = trimBlankEdges(blockLinesRaw)
  const n = block.length
  if (n === 0 || docLines.length === 0) return null
  const docNorm = docLines.map(norm)
  const blockNorm = block.map(norm)
  const nonBlank = blockNorm.filter(Boolean).length

  const starts = new Set<number>()
  const ends = new Set<number>()
  for (let i = 0; i < Math.min(3, n); i++) for (const p of positions(docNorm, block[i])) starts.add(p - i)
  for (let j = n - 1; j >= Math.max(0, n - 3); j--) for (const q of positions(docNorm, block[j])) ends.add(q + (n - 1 - j))

  const candidates: Array<[number, number]> = []
  const minLen = Math.max(1, Math.floor(n * 0.5) - 2)
  const maxLen = n * 2 + 3
  for (const s of starts) {
    let paired = false
    for (const e of ends) {
      const len = e - s + 1
      if (len >= minLen && len <= maxLen) {
        candidates.push([s, e])
        paired = true
      }
    }
    if (!paired) candidates.push([s, s + n - 1])
  }
  for (const e of ends) candidates.push([e - n + 1, e])

  let best: { s: number; e: number; score: number } | null = null
  for (const [s0, e0] of candidates) {
    const s = Math.max(0, s0)
    const e = Math.min(docLines.length - 1, e0)
    if (e < s) continue
    const hits = overlap(docNorm, s, e, blockNorm)
    const len = e - s + 1
    // reward shared lines, penalise doc lines the block does not account for, then distance from the cursor
    const score = hits * 10 - Math.max(0, len - hits) * 4 - Math.abs(len - n) - Math.min(1, Math.abs(s + 1 - hintLine) / 10_000)
    if (!best || score > best.score) best = { s, e, score }
  }
  if (!best) return null
  const hits = overlap(docNorm, best.s, best.e, blockNorm)
  // need real correspondence: at least 40% of the block's non-blank lines (and ≥ 2 for blocks of 3+ lines)
  if (hits < Math.max(1, Math.ceil(nonBlank * 0.4)) || (n >= 3 && hits < 2)) return null
  return { fromLine: best.s + 1, toLine: best.e + 1 }
}
