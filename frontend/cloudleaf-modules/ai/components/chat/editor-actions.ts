/**
 * Apply chat code blocks to the active editor. Every edit is a normal CodeMirror transaction
 * (userEvent "input.ai"), so it goes through Overleaf's OT pipeline and undo history like typing.
 */
import { EditorSelection } from '@codemirror/state'
import { getActiveEditor } from '../../editor-registry'
import { locateBlockRegion, trimBlankEdges } from '../../shared/apply-block'

export class ApplyError extends Error {}

function editor() {
  const ed = getActiveEditor()
  if (!ed) throw new ApplyError('Open a file in the editor first.')
  return ed
}

export function hasSelection(): boolean {
  const ed = getActiveEditor()
  return !!ed && !ed.view.state.selection.main.empty
}

export function insertAtCursor(text: string): void {
  const { view } = editor()
  const pos = view.state.selection.main.head
  view.dispatch({
    changes: { from: pos, insert: text },
    selection: EditorSelection.cursor(pos + text.length),
    userEvent: 'input.ai',
    scrollIntoView: true,
  })
  view.focus()
}

export function replaceSelection(text: string): void {
  const { view } = editor()
  const { from, to, empty } = view.state.selection.main
  if (empty) throw new ApplyError('Select the text to replace first.')
  view.dispatch({
    changes: { from, to, insert: text },
    selection: EditorSelection.range(from, from + text.length),
    userEvent: 'input.ai',
    scrollIntoView: true,
  })
  view.focus()
}

export interface DiffPlan {
  docId: string | null
  from: number
  to: number
  before: string
  after: string
  /** Human-readable target, e.g. "lines 12–18" or "selection". */
  label: string
}

export interface DiffHint {
  /** Line range named by the model (```latex lines=12-18), valid for `path`. */
  lines?: { from: number; to: number }
  /** File the answer was written against (the current-file chip of the question). */
  path?: string | null
  /** Path of the file open in the editor now. */
  currentPath?: string | null
}

/**
 * Work out which text a code block replaces: the selection if any; else the line range the model
 * named (if the answer was about the file that is open now); else the best-matching region.
 */
export function planDiff(blockText: string, hint: DiffHint = {}): DiffPlan {
  const ed = editor()
  const { state } = ed.view
  const sel = state.selection.main
  if (!sel.empty) {
    const a = state.doc.lineAt(sel.from).number
    const b = state.doc.lineAt(sel.to).number
    return { docId: ed.docId, from: sel.from, to: sel.to, before: state.sliceDoc(sel.from, sel.to), after: blockText, label: `selection (lines ${a}–${b})` }
  }
  const lines = state.doc.toJSON()
  const block = trimBlankEdges(blockText.split('\n'))
  const named = hint.lines && (!hint.path || !hint.currentPath || hint.path === hint.currentPath) ? hint.lines : null
  const region =
    named && named.to <= state.doc.lines
      ? { fromLine: named.from, toLine: named.to }
      : locateBlockRegion(lines, block, state.doc.lineAt(sel.head).number)
  if (!region) {
    throw new ApplyError("Couldn't tell which lines this block rewrites. Select the text to replace, then click Apply as diff again (or use Insert).")
  }
  const from = state.doc.line(region.fromLine).from
  const to = state.doc.line(region.toLine).to
  return {
    docId: ed.docId,
    from,
    to,
    before: state.sliceDoc(from, to),
    after: block.join('\n'),
    label: region.fromLine === region.toLine ? `line ${region.fromLine}` : `lines ${region.fromLine}–${region.toLine}`,
  }
}

/** Apply a previously previewed plan; refuses if the target text changed meanwhile and can't be relocated uniquely. */
export function applyDiff(plan: DiffPlan): void {
  const ed = editor()
  const { view } = ed
  if (ed.docId !== plan.docId) throw new ApplyError('A different file is open now. Switch back to apply this change.')
  let { from, to } = plan
  if (view.state.sliceDoc(from, to) !== plan.before) {
    const doc = view.state.doc.toString()
    const idx = plan.before ? doc.indexOf(plan.before) : -1
    if (idx < 0 || doc.indexOf(plan.before, idx + 1) >= 0) throw new ApplyError('The text changed since the preview. Preview the diff again.')
    from = idx
    to = idx + plan.before.length
  }
  view.dispatch({
    changes: { from, to, insert: plan.after },
    selection: EditorSelection.range(from, from + plan.after.length),
    userEvent: 'input.ai',
    scrollIntoView: true,
  })
  view.focus()
}
