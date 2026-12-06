/** Read-only line diff (old → new) shown before the user accepts an AI edit. */
import { useMemo } from 'react'
import { diffLines } from '../shared/line-diff'

const COLORS = {
  add: { background: 'var(--bg-success-03, #e6f4ea)', color: 'var(--content-positive, #1b5e20)' },
  remove: { background: 'var(--bg-danger-03, #fdecea)', color: 'var(--content-danger, #b71c1c)', textDecoration: 'line-through' },
  equal: { color: 'var(--content-secondary, #555)' },
} as const

export default function AiDiffView({ before, after, maxHeight = 360 }: { before: string; after: string; maxHeight?: number }) {
  const ops = useMemo(() => diffLines(before === '' ? [] : before.split('\n'), after === '' ? [] : after.split('\n')), [before, after])
  // collapse long runs of unchanged lines
  const rows: Array<{ type: 'add' | 'remove' | 'equal' | 'skip'; line: string }> = []
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    if (op.type === 'equal') {
      let j = i
      while (j < ops.length && ops[j].type === 'equal') j++
      const run = j - i
      if (run > 6) {
        if (i > 0) rows.push(ops[i], ops[i + 1])
        rows.push({ type: 'skip', line: `… ${run - (i > 0 ? 2 : 0) - (j < ops.length ? 2 : 0)} unchanged lines …` })
        if (j < ops.length) rows.push(ops[j - 2], ops[j - 1])
        i = j - 1
        continue
      }
    }
    rows.push(op)
  }
  return (
    <pre className="cl-ai-diff mb-0" style={{ maxHeight, overflow: 'auto', fontSize: '0.85em', border: '1px solid var(--border-divider, #ddd)', borderRadius: 4, padding: 0 }}>
      {rows.map((r, i) => (
        <div key={i} style={{ padding: '0 0.5em', whiteSpace: 'pre-wrap', ...(r.type === 'skip' ? { fontStyle: 'italic', opacity: 0.6 } : COLORS[r.type]) }}>
          <span aria-hidden="true" style={{ userSelect: 'none', display: 'inline-block', width: '1.2em' }}>
            {r.type === 'add' ? '+' : r.type === 'remove' ? '−' : ' '}
          </span>
          {r.line || ' '}
        </div>
      ))}
    </pre>
  )
}
