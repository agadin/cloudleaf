// Proves the cloudleaf-modules wiring: adds data-cloudleaf-modules="placeholder"
// to the CodeMirror root element. Overleaf calls `extension(options)` for every
// `sourceEditorExtensions` entry (features/source-editor/extensions/index.ts).
import { EditorView } from '@codemirror/view'
import type { Extension } from '@codemirror/state'

export const extension = (): Extension =>
  EditorView.editorAttributes.of({ 'data-cloudleaf-modules': 'placeholder' })
