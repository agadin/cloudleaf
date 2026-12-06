/**
 * Cloudleaf AI CodeMirror 6 extension (module key: sourceEditorExtensions).
 * Overleaf calls `extension(options)` from createExtensions() for every new editor state.
 *
 * - Inline ghost text: 400 ms debounce after typing, in-flight request aborted on every keystroke
 *   or cursor move, client-side LRU cache, mode Off / Code & math only / Everywhere.
 * - Tab accepts, Esc dismisses, Alt-\ triggers manually (works even in mode Off),
 *   Mod-k opens the AI command popup (also in Overleaf's command registry).
 */
import { EditorSelection, Prec, StateEffect, StateField, type Extension } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, type ViewUpdate } from '@codemirror/view'
import { completionStatus } from '@codemirror/autocomplete'
import { AiRequestError, requestCompletion } from './api'
import { clearActiveEditor, notifyEditorChange, projectMacros, refreshDocMeta, setActiveEditor } from './editor-registry'
import { getInlineMode } from './settings-store'
import { shouldAutoSuggest } from './shared/context-detector'
import { DEFAULT_LINES_AFTER, DEFAULT_LINES_BEFORE, trimContext } from './shared/latex-context'
import { detectAt } from './tree-context'

export const DEBOUNCE_MS = 400
export const OPEN_COMMAND_EVENT = 'cloudleaf-ai:open-command'

// ---------------- ghost text state ----------------

interface Ghost {
  pos: number
  text: string
  /** Informational notice (e.g. rate limited) — not acceptable with Tab. */
  notice?: boolean
}

const setGhost = StateEffect.define<Ghost | null>()

class GhostWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly notice: boolean,
  ) {
    super()
  }
  eq(other: GhostWidget) {
    return other.text === this.text && other.notice === this.notice
  }
  toDOM() {
    const span = document.createElement('span')
    span.className = this.notice ? 'cl-ai-ghost cl-ai-ghost-notice' : 'cl-ai-ghost'
    span.textContent = this.text
    span.setAttribute('aria-hidden', 'true')
    if (!this.notice) span.title = 'AI suggestion: Tab to accept, Esc to dismiss'
    return span
  }
  ignoreEvent() {
    return true
  }
}

const ghostField = StateField.define<Ghost | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setGhost)) return e.value
    if (!value) return null
    if (tr.docChanged) {
      // "type-through": the user typed exactly the next characters of the suggestion
      let next: Ghost | null = null
      let changes = 0
      tr.changes.iterChanges((fromA, toA, _fromB, toB, inserted) => {
        changes++
        const ins = inserted.toString()
        if (!value.notice && fromA === value.pos && toA === fromA && ins && value.text.startsWith(ins) && ins.length < value.text.length) {
          next = { pos: toB, text: value.text.slice(ins.length) }
        }
      })
      if (changes === 1 && next) return next
      if (!tr.isUserEvent('input') && !tr.isUserEvent('delete') && !tr.isUserEvent('undo') && !tr.isUserEvent('redo')) {
        // remote (collaborator / OT) change elsewhere: keep the ghost, mapped
        return { ...value, pos: tr.changes.mapPos(value.pos, 1) }
      }
      return null
    }
    if (tr.selection) {
      const sel = tr.state.selection.main
      if (!sel.empty || sel.head !== value.pos) return null
    }
    return value
  },
  provide: f =>
    EditorView.decorations.from(f, g =>
      g ? Decoration.set([Decoration.widget({ widget: new GhostWidget(g.text, !!g.notice), side: 1 }).range(g.pos)]) : Decoration.none,
    ),
})

const ghostTheme = EditorView.baseTheme({
  '.cl-ai-ghost': { opacity: '0.45', fontStyle: 'italic', whiteSpace: 'pre-wrap', pointerEvents: 'none' },
  '.cl-ai-ghost-notice': { opacity: '0.6', fontStyle: 'normal', fontSize: '85%', paddingLeft: '0.5em', fontFamily: 'var(--font-sans, sans-serif)' },
})

// ---------------- client cache ----------------

const clientCache = new Map<string, string>()
function cacheGet(k: string) {
  const v = clientCache.get(k)
  if (v !== undefined) {
    clientCache.delete(k)
    clientCache.set(k, v)
  }
  return v
}
function cachePut(k: string, v: string) {
  clientCache.set(k, v)
  if (clientCache.size > 200) {
    const first = clientCache.keys().next().value
    if (first !== undefined) clientCache.delete(first)
  }
}

// ---------------- controller ----------------

/** Rest of the line after the cursor must be empty or only closing chars for auto-trigger. */
const TAIL_OK = /^[\s)}\]$]*$/

let pausedUntil = 0 // shared across editors: upstream limits are account-wide

function buildController(docId: string | null, docName: string | null) {
  return ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | null = null
      inflight: AbortController | null = null
      noticeTimer: ReturnType<typeof setTimeout> | null = null

      constructor(readonly view: EditorView) {
        setActiveEditor({ view, docId, docName })
        refreshDocMeta(docId, () => view.state.doc.toString(), true)
      }

      update(u: ViewUpdate) {
        if (u.focusChanged && u.view.hasFocus) setActiveEditor({ view: u.view, docId, docName })
        if (u.docChanged || u.selectionSet) {
          this.cancel()
          notifyEditorChange()
        }
        if (u.docChanged && u.transactions.some(tr => tr.isUserEvent('input.type'))) this.schedule()
      }

      cancel() {
        if (this.timer) clearTimeout(this.timer)
        this.timer = null
        if (this.inflight) this.inflight.abort()
        this.inflight = null
      }

      schedule() {
        if (getInlineMode() === 'off') return
        this.timer = setTimeout(() => {
          this.timer = null
          void this.request(false)
        }, DEBOUNCE_MS)
      }

      showNotice(text: string) {
        const pos = this.view.state.selection.main.head
        this.view.dispatch({ effects: setGhost.of({ pos, text, notice: true }) })
        if (this.noticeTimer) clearTimeout(this.noticeTimer)
        this.noticeTimer = setTimeout(() => {
          const g = this.view.state.field(ghostField, false)
          if (g?.notice) this.view.dispatch({ effects: setGhost.of(null) })
        }, 3000)
      }

      async request(manual: boolean) {
        const view = this.view
        const state = view.state
        const sel = state.selection.main
        if (!sel.empty || state.selection.ranges.length > 1) return
        if (!manual && completionStatus(state) === 'active') return
        if (!manual && Date.now() < pausedUntil) return
        const pos = sel.head
        const shown = state.field(ghostField, false)
        if (!manual && shown && !shown.notice && shown.pos === pos) return // user is typing through a suggestion
        const line = state.doc.lineAt(pos)
        if (!manual && !TAIL_OK.test(state.doc.sliceString(pos, line.to))) return

        const mode = getInlineMode()
        const ctx = detectAt(state, pos)
        if (!manual && !shouldAutoSuggest(mode, ctx)) return

        const startLine = state.doc.line(Math.max(1, line.number - DEFAULT_LINES_BEFORE))
        const endLine = state.doc.line(Math.min(state.doc.lines, line.number + DEFAULT_LINES_AFTER))
        refreshDocMeta(docId, () => state.doc.toString())
        const { macros, packages } = projectMacros()
        const t = trimContext(state.doc.sliceString(startLine.from, pos), state.doc.sliceString(pos, endLine.to), macros)

        const key = `${ctx.kind}\u0001${t.prefix.slice(-400)}\u0001${t.suffix.slice(0, 160)}`
        const cached = cacheGet(key)
        if (cached !== undefined) {
          if (cached) view.dispatch({ effects: setGhost.of({ pos, text: cached }) })
          return
        }

        this.cancel()
        const ac = new AbortController()
        this.inflight = ac
        try {
          const res = await requestCompletion(
            {
              prefix: t.prefix,
              suffix: t.suffix,
              macros: t.macros,
              packages,
              contextKind: ctx.kind,
              env: ctx.env,
              mode,
              manual,
              docName: docName ?? undefined,
            },
            ac.signal,
          )
          if (ac.signal.aborted) return
          cachePut(key, res.completion)
          // only show if nothing moved while we waited
          if (view.state.doc !== state.doc || view.state.selection.main.head !== pos) return
          if (res.completion) view.dispatch({ effects: setGhost.of({ pos, text: res.completion }) })
          else if (manual) this.showNotice('AI: no suggestion')
        } catch (err) {
          if (ac.signal.aborted || (err as Error)?.name === 'AbortError') return
          if (err instanceof AiRequestError && err.status === 429) {
            const secs = err.retryAfter ?? 10
            pausedUntil = Date.now() + secs * 1000
            this.showNotice(`AI rate-limited — suggestions resume in ${secs}s`)
          } else if (manual) {
            this.showNotice(`AI error: ${(err as Error)?.message ?? 'unknown'}`)
          }
        } finally {
          if (this.inflight === ac) this.inflight = null
        }
      }

      destroy() {
        this.cancel()
        if (this.noticeTimer) clearTimeout(this.noticeTimer)
        clearActiveEditor(this.view)
      }
    },
  )
}

// ---------------- commands / keymap ----------------

function acceptGhost(view: EditorView): boolean {
  const g = view.state.field(ghostField, false)
  if (!g || g.notice || !g.text) return false
  if (completionStatus(view.state) === 'active') return false // let autocomplete own Tab
  view.dispatch({
    changes: { from: g.pos, insert: g.text },
    selection: EditorSelection.cursor(g.pos + g.text.length),
    effects: setGhost.of(null),
    userEvent: 'input.complete',
    scrollIntoView: true,
  })
  return true
}

/** Accept only the next word of the suggestion (Mod-ArrowRight). */
function acceptWord(view: EditorView): boolean {
  const g = view.state.field(ghostField, false)
  if (!g || g.notice || !g.text) return false
  const m = g.text.match(/^\s*\S+/)
  if (!m) return false
  const part = m[0]
  view.dispatch({
    changes: { from: g.pos, insert: part },
    selection: EditorSelection.cursor(g.pos + part.length),
    effects: setGhost.of(part.length < g.text.length ? { pos: g.pos + part.length, text: g.text.slice(part.length) } : null),
    userEvent: 'input.complete',
  })
  return true
}

function dismissGhost(view: EditorView): boolean {
  const g = view.state.field(ghostField, false)
  if (!g) return false
  view.dispatch({ effects: setGhost.of(null) })
  return true
}

export function openAiCommand(detail: { preset?: string } = {}): void {
  window.dispatchEvent(new CustomEvent(OPEN_COMMAND_EVENT, { detail }))
}

// ---------------- module entry ----------------

export const extension = (options: Record<string, any>): Extension => {
  const docId: string | null = options?.currentDoc?.currentDoc?.doc_id ?? null
  const docName: string | null = options?.docName ?? null
  let controller: ReturnType<typeof buildController>
  const manualTrigger = (view: EditorView) => {
    const plugin = view.plugin(controller)
    if (!plugin) return false
    plugin.cancel()
    void plugin.request(true)
    return true
  }
  controller = buildController(docId, docName)
  return [
    ghostField,
    ghostTheme,
    controller,
    Prec.highest(
      keymap.of([
        { key: 'Tab', run: acceptGhost },
        { key: 'Escape', run: dismissGhost },
        { key: 'Mod-ArrowRight', run: acceptWord },
        { key: 'Alt-\\', run: manualTrigger },
        {
          key: 'Mod-k',
          run: () => {
            openAiCommand()
            return true
          },
          preventDefault: true,
        },
      ]),
    ),
  ]
}

export default extension
