/** Minimal line diff utilities for the accept/reject preview (pure TS). */
import type { LinePatch } from './protocol'

export type DiffOp = { type: 'equal' | 'add' | 'remove'; line: string }

/** LCS line diff. Falls back to "remove all, add all" for very large inputs. */
export function diffLines(oldLines: string[], newLines: string[]): DiffOp[] {
  // trim common head/tail first (cheap and keeps the LCS table small)
  let head = 0
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head++
  let tail = 0
  while (
    tail < oldLines.length - head &&
    tail < newLines.length - head &&
    oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]
  )
    tail++
  const a = oldLines.slice(head, oldLines.length - tail)
  const b = newLines.slice(head, newLines.length - tail)
  const ops: DiffOp[] = oldLines.slice(0, head).map(line => ({ type: 'equal' as const, line }))

  if (a.length * b.length > 4_000_000) {
    for (const line of a) ops.push({ type: 'remove', line })
    for (const line of b) ops.push({ type: 'add', line })
  } else {
    const n = a.length
    const m = b.length
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        ops.push({ type: 'equal', line: a[i] })
        i++
        j++
      } else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push({ type: 'remove', line: a[i++] })
      else ops.push({ type: 'add', line: b[j++] })
    }
    while (i < n) ops.push({ type: 'remove', line: a[i++] })
    while (j < m) ops.push({ type: 'add', line: b[j++] })
  }
  for (const line of oldLines.slice(oldLines.length - tail)) ops.push({ type: 'equal', line })
  return ops
}

/**
 * Smallest single-hunk patch turning oldLines into newLines, expressed in
 * document line numbers (oldLines[0] is document line `startLine`). null if identical.
 */
export function minimalLinePatch(oldLines: string[], newLines: string[], startLine: number): LinePatch | null {
  let head = 0
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head++
  if (head === oldLines.length && head === newLines.length) return null
  let tail = 0
  while (
    tail < oldLines.length - head &&
    tail < newLines.length - head &&
    oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]
  )
    tail++
  return {
    fromLine: startLine + head,
    toLine: startLine + oldLines.length - tail - 1,
    newLines: newLines.slice(head, newLines.length - tail),
  }
}

/** Apply a LinePatch to a full document's lines (pure; for tests and fallback). */
export function applyLinePatch(docLines: string[], patch: LinePatch): string[] {
  const from = patch.fromLine - 1
  const deleteCount = patch.toLine - patch.fromLine + 1
  return [...docLines.slice(0, from), ...patch.newLines, ...docLines.slice(from + deleteCount)]
}
