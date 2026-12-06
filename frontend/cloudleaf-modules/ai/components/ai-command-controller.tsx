/**
 * AI command popup (module key: mainEditorLayoutModals).
 * Opens on Mod-k in the editor, the floating-menu button, or Overleaf command-registry entries
 * ("make this a table", "convert to align", "fix this", free-form instruction).
 * Streams the result from POST /api/cloudleaf/ai/command, shows a diff, and applies it
 * as a normal CodeMirror transaction on Accept (so it flows through OT like typing).
 */
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import { EditorSelection } from '@codemirror/state'
import { OLModal, OLModalBody, OLModalFooter, OLModalHeader, OLModalTitle } from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import { useCommandRegistry } from '@/features/ide-react/context/command-registry-context'
import { isMac } from '@/shared/utils/os'
import { AiRequestError, streamCommand, withRateLimitRetry } from '../api'
import { getActiveEditor, projectMacros } from '../editor-registry'
import { OPEN_COMMAND_EVENT } from '../extension'
import type { CommandPreset } from '../shared/protocol'
import AiDiffView from './diff-view'
import AiNotice from './rate-limit-notice'

type Phase = 'input' | 'streaming' | 'review' | 'error'

interface Target {
  from: number
  to: number
  text: string
  docId: string | null
}

const PRESETS: Array<{ preset: CommandPreset; label: string; icon: string }> = [
  { preset: 'table', label: 'Make this a table', icon: 'table_chart' },
  { preset: 'align', label: 'Convert to align', icon: 'functions' },
  { preset: 'fix', label: 'Fix this', icon: 'build' },
]

function captureTarget(preset?: CommandPreset): Target | null {
  const ed = getActiveEditor()
  if (!ed) return null
  const { state } = ed.view
  let { from, to } = state.selection.main
  if (from === to && preset === 'fix') {
    // "fix this" with no selection → the current line
    const line = state.doc.lineAt(from)
    from = line.from
    to = line.to
  }
  return { from, to, text: state.sliceDoc(from, to), docId: ed.docId }
}

export default function AiCommandController() {
  const [show, setShow] = useState(false)
  const [phase, setPhase] = useState<Phase>('input')
  const [instruction, setInstruction] = useState('')
  const [preset, setPreset] = useState<CommandPreset>('free')
  const [output, setOutput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [waitS, setWaitS] = useState(0)
  const targetRef = useRef<Target | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const reset = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    setPhase('input')
    setOutput('')
    setError(null)
    setWaitS(0)
  }, [])

  const close = useCallback(() => {
    reset()
    setShow(false)
    getActiveEditor()?.view.focus()
  }, [reset])

  const run = useCallback(async (p: CommandPreset, instr: string) => {
    const target = targetRef.current
    const ed = getActiveEditor()
    if (!target || !ed) {
      setError('Open a document in the editor first.')
      setPhase('error')
      return
    }
    const { state } = ed.view
    const before = state.sliceDoc(state.doc.line(Math.max(1, state.doc.lineAt(target.from).number - 30)).from, target.from)
    const after = state.sliceDoc(target.to, state.doc.line(Math.min(state.doc.lines, state.doc.lineAt(target.to).number + 10)).to)
    const { macros, packages } = projectMacros()
    abortRef.current?.abort()
    const ac = new AbortController()
    abortRef.current = ac
    setPreset(p)
    setPhase('streaming')
    setOutput('')
    setError(null)
    try {
      const text = await withRateLimitRetry(
        () => {
          setOutput('')
          return streamCommand(
            { preset: p, instruction: instr || undefined, selection: target.text, before, after, macros: macros.join('\n'), packages, docName: ed.docName ?? undefined },
            ev => {
              if (ev.type === 'delta') setOutput(o => o + ev.text)
            },
            ac.signal,
          )
        },
        setWaitS,
        ac.signal,
      )
      if (ac.signal.aborted) return
      setOutput(text)
      setPhase('review')
    } catch (err) {
      if (ac.signal.aborted) return
      setError(err instanceof AiRequestError && err.status === 429 ? `AI is rate limited (try again in ${err.retryAfter ?? 60}s).` : (err as Error).message)
      setPhase('error')
    }
  }, [])

  const open = useCallback(
    (p?: CommandPreset) => {
      reset()
      targetRef.current = captureTarget(p)
      setInstruction('')
      setPreset(p ?? 'free')
      setShow(true)
      if (p && p !== 'free') void run(p, '')
    },
    [reset, run],
  )

  useEffect(() => {
    const onOpen = (e: Event) => open((e as CustomEvent<{ preset?: CommandPreset }>).detail?.preset)
    window.addEventListener(OPEN_COMMAND_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_COMMAND_EVENT, onOpen)
  }, [open])

  // Overleaf command registry (shown in menus / command palette where enabled)
  const { register, unregister } = useCommandRegistry()
  useEffect(() => {
    const cmds = [
      { id: 'cloudleaf-ai-command', label: 'AI: Edit with instruction…', handler: () => open() },
      ...PRESETS.map(p => ({ id: `cloudleaf-ai-${p.preset}`, label: `AI: ${p.label}`, handler: () => open(p.preset) })),
      {
        id: 'cloudleaf-ai-chat',
        label: 'AI: Open chat panel',
        // rail.tsx listens for this event (same mechanism Overleaf uses to open its own tabs)
        handler: () => window.dispatchEvent(new CustomEvent('ui:select-rail-tab', { detail: { tab: 'cloudleaf-ai-chat', open: true } })),
      },
    ]
    register(...cmds)
    return () => unregister(...cmds.map(c => c.id))
  }, [register, unregister, open])

  const accept = useCallback(() => {
    const ed = getActiveEditor()
    const target = targetRef.current
    if (!ed || !target) return
    const { view } = ed
    let { from, to } = target
    if (ed.docId !== target.docId || view.state.sliceDoc(from, to) !== target.text) {
      // document changed meanwhile: relocate the original text if it is unique
      const doc = view.state.doc.toString()
      const idx = target.text ? doc.indexOf(target.text) : -1
      if (idx < 0 || doc.indexOf(target.text, idx + 1) >= 0) {
        setError('The text changed while the AI was working; the edit was not applied.')
        setPhase('error')
        return
      }
      from = idx
      to = idx + target.text.length
    }
    view.dispatch({
      changes: { from, to, insert: output },
      selection: EditorSelection.range(from, from + output.length),
      userEvent: 'input.ai',
      scrollIntoView: true,
    })
    close()
  }, [output, close])

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (instruction.trim()) void run('free', instruction.trim())
  }

  const target = targetRef.current
  const shortcut = isMac ? '⌘K' : 'Ctrl+K'

  return (
    <OLModal show={show} onHide={close} size="lg" id="cloudleaf-ai-command-modal">
      <OLModalHeader>
        <OLModalTitle>AI edit {target && target.text ? '(selection)' : '(at cursor)'}</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        <form onSubmit={submit} className="mb-3">
          <OLFormControl
            autoFocus
            type="text"
            placeholder={target?.text ? 'Describe how to change the selection…' : 'Describe what to insert…'}
            value={instruction}
            onChange={e => setInstruction((e.target as HTMLInputElement).value)}
            disabled={phase === 'streaming'}
            aria-label="AI instruction"
          />
        </form>
        <div className="d-flex gap-2 flex-wrap mb-3">
          {PRESETS.map(p => (
            <OLButton
              key={p.preset}
              variant="secondary"
              size="sm"
              leadingIcon={p.icon}
              disabled={phase === 'streaming'}
              onClick={() => {
                targetRef.current = targetRef.current ?? captureTarget(p.preset)
                void run(p.preset, instruction.trim())
              }}
            >
              {p.label}
            </OLButton>
          ))}
        </div>
        {waitS > 0 && <AiNotice type="warning" content={`AI is rate limited — retrying in ${waitS}s…`} />}
        {phase === 'error' && error && <AiNotice type="error" content={error} />}
        {phase === 'streaming' && (
          <pre className="mb-0" style={{ maxHeight: 360, overflow: 'auto', fontSize: '0.85em', whiteSpace: 'pre-wrap' }}>
            {output || 'Thinking…'}
          </pre>
        )}
        {phase === 'review' && <AiDiffView before={target?.text ?? ''} after={output} />}
        {phase === 'input' && (
          <div className="text-muted small">
            Enter runs the instruction on {target?.text ? 'the selection' : 'the cursor position'}. Shortcut: {shortcut}. Preset: {preset}.
          </div>
        )}
      </OLModalBody>
      <OLModalFooter>
        {phase === 'review' ? (
          <>
            <OLButton variant="secondary" onClick={close}>
              Reject
            </OLButton>
            <OLButton variant="secondary" onClick={() => void run(preset, instruction.trim())}>
              Try again
            </OLButton>
            <OLButton variant="primary" onClick={accept}>
              Accept
            </OLButton>
          </>
        ) : (
          <>
            <OLButton variant="secondary" onClick={close}>
              {phase === 'streaming' ? 'Cancel' : 'Close'}
            </OLButton>
            <OLButton variant="primary" disabled={phase === 'streaming' || !instruction.trim()} onClick={() => void run('free', instruction.trim())}>
              Run
            </OLButton>
          </>
        )}
      </OLModalFooter>
    </OLModal>
  )
}
