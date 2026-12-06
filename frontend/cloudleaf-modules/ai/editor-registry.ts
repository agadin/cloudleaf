/**
 * Module-level registry of the active CodeMirror view (set by the extension's ViewPlugin),
 * so React components outside the editor tree (log pane, modals) can read/apply text.
 */
import type { EditorView } from '@codemirror/view'
import { extractMacros, extractPackages } from './shared/latex-context'

export interface ActiveEditor {
  view: EditorView
  docId: string | null
  docName: string | null
}

let active: ActiveEditor | null = null
const listeners = new Set<(e: ActiveEditor | null) => void>()

export function setActiveEditor(e: ActiveEditor | null): void {
  active = e
  for (const l of listeners) l(e)
  notifyEditorChange()
}

// ---- selection/doc change notifications (chat panel context chips) ----
const changeListeners = new Set<() => void>()

/** Called by the extension on selection/doc changes; listeners should debounce. */
export function notifyEditorChange(): void {
  for (const l of changeListeners) l()
}

export function onEditorChange(l: () => void): () => void {
  changeListeners.add(l)
  return () => changeListeners.delete(l)
}
export function clearActiveEditor(view: EditorView): void {
  if (active?.view === view) setActiveEditor(null)
}
export function getActiveEditor(): ActiveEditor | null {
  return active
}

/** Resolve when the editor shows `docId` (after openDocWithId), or reject after timeout. */
export function waitForDoc(docId: string, timeoutMs = 8000): Promise<ActiveEditor> {
  if (active?.docId === docId) return Promise.resolve(active)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      listeners.delete(l)
      reject(new Error('Timed out opening the file in the editor'))
    }, timeoutMs)
    const l = (e: ActiveEditor | null) => {
      if (e?.docId === docId) {
        clearTimeout(timer)
        listeners.delete(l)
        resolve(e)
      }
    }
    listeners.add(l)
  })
}

// ---- project-wide macro/package memory (macros usually live in main.tex's preamble) ----
const macrosByDoc = new Map<string, { macros: string[]; packages: string[]; at: number }>()
const MACRO_REFRESH_MS = 30_000

export function refreshDocMeta(docId: string | null, getText: () => string, force = false): void {
  const key = docId ?? 'unknown'
  const prev = macrosByDoc.get(key)
  if (!force && prev && Date.now() - prev.at < MACRO_REFRESH_MS) return
  const text = getText()
  macrosByDoc.set(key, { macros: extractMacros(text), packages: extractPackages(text), at: Date.now() })
}

export function projectMacros(): { macros: string[]; packages: string[] } {
  const macros = new Set<string>()
  const packages = new Set<string>()
  for (const v of macrosByDoc.values()) {
    v.macros.forEach(m => macros.add(m))
    v.packages.forEach(p => packages.add(p))
  }
  return { macros: [...macros].slice(0, 60), packages: [...packages].slice(0, 60) }
}
