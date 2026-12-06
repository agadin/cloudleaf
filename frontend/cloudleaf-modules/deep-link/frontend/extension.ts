// Cloudleaf deep-link: `/project/:id?doc=<docId>#cl-line=<n>` opens the doc (Overleaf's `?doc=` deep
// link, features/ide-react/context/deep-link-context.tsx) and this extension then selects line <n> and
// scrolls it into view, once. The hash is cleared afterwards so later doc switches are unaffected.
import { EditorSelection, type Extension } from '@codemirror/state'
import { EditorView, ViewPlugin } from '@codemirror/view'

const HASH_RE = /(?:^#|&)cl-line=(\d+)/

function pendingLine(): number | null {
  const m = HASH_RE.exec(window.location.hash)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) && n > 0 ? n : null
}

function clearHash() {
  const url = new URL(window.location.href)
  url.hash = ''
  window.history.replaceState(window.history.state, '', url.toString())
}

function jump(view: EditorView, lineNo: number): boolean {
  const doc = view.state.doc
  if (doc.length === 0) return false // doc text not loaded yet
  const line = doc.line(Math.min(lineNo, doc.lines))
  view.dispatch({
    selection: EditorSelection.range(line.from, line.to),
    effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
  })
  view.focus()
  return true
}

const deepLinkPlugin = ViewPlugin.define(view => {
  let timer: number | undefined
  let tries = 0
  const attempt = () => {
    const lineNo = pendingLine()
    if (lineNo == null) return
    // wait for Overleaf's own "restore cursor position" to finish, then jump
    if (jump(view, lineNo)) clearHash()
    else if (++tries < 40) timer = window.setTimeout(attempt, 150)
  }
  if (pendingLine() != null) timer = window.setTimeout(attempt, 400)
  return {
    destroy() {
      window.clearTimeout(timer)
    },
  }
})

export const extension = (): Extension => deepLinkPlugin
