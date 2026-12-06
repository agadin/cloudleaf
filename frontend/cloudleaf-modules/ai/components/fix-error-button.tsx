/**
 * "Fix with AI" button on compile-error log entries (module key: pdfLogEntryHeaderActionComponents,
 * rendered by LogEntryHeader with props { logEntry, id }).
 * Opens the erroring file if needed, sends the error + ~30 surrounding lines to
 * POST /api/cloudleaf/ai/fix-error and shows the proposed patch for accept/reject.
 */
import { useCallback, useRef, useState } from 'react'
import { OLModal, OLModalBody, OLModalFooter, OLModalHeader, OLModalTitle } from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import { useFileTreePathContext } from '@/features/file-tree/contexts/file-tree-path'
import { useEditorManagerContext } from '@/features/ide-react/context/editor-manager-context'
import type { LogEntry } from '@/features/pdf-preview/util/types'
import { AiRequestError, requestFix, withRateLimitRetry } from '../api'
import { getActiveEditor, projectMacros, waitForDoc, type ActiveEditor } from '../editor-registry'
import { excerptAround } from '../shared/latex-context'
import { applyLinePatch } from '../shared/line-diff'
import type { FixErrorResponse } from '../shared/protocol'
import AiDiffView from './diff-view'
import AiNotice from './rate-limit-notice'

type Phase = 'idle' | 'loading' | 'review' | 'error'

function docLines(ed: ActiveEditor): string[] {
  return ed.view.state.doc.toJSON()
}

export default function FixErrorButton({ logEntry, id }: { logEntry?: LogEntry; id?: string }) {
  const { findEntityByPath } = useFileTreePathContext()
  const { openDocWithId } = useEditorManagerContext()
  const [phase, setPhase] = useState<Phase>('idle')
  const [result, setResult] = useState<FixErrorResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [waitS, setWaitS] = useState(0)
  const [excerpt, setExcerpt] = useState<{ startLine: number; lines: string[] } | null>(null)
  const edRef = useRef<ActiveEditor | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const run = useCallback(
    async (retry = false) => {
      if (!logEntry) return
      abortRef.current?.abort()
      const ac = new AbortController()
      abortRef.current = ac
      setPhase('loading')
      setError(null)
      setResult(null)
      try {
        // 1. find & open the erroring doc
        let ed = getActiveEditor()
        const file = logEntry.file?.replace(/^\.\//, '')
        if (file) {
          const found = findEntityByPath(file)
          if (found?.type === 'doc') {
            if (ed?.docId !== found.entity._id) {
              await openDocWithId(found.entity._id)
              ed = await waitForDoc(found.entity._id)
            }
          }
        }
        if (!ed) throw new Error('Open the file in the editor to use AI fixes.')
        edRef.current = ed
        // 2. excerpt around the error line
        const lines = docLines(ed)
        const line = logEntry.line ?? ed.view.state.doc.lineAt(ed.view.state.selection.main.head).number
        const ex = excerptAround(lines, line, 20, 10)
        setExcerpt(ex)
        const { macros, packages } = projectMacros()
        // 3. ask the model (waits out 429s with a visible countdown)
        const res = await withRateLimitRetry(
          () =>
            requestFix(
              {
                error: { message: logEntry.message ?? String(logEntry.raw ?? '').slice(0, 300), content: logEntry.content, file: logEntry.file, line: logEntry.line },
                excerpt: ex,
                macros: macros.join('\n'),
                packages,
                docName: ed!.docName ?? undefined,
                retry,
              },
              ac.signal,
            ),
          setWaitS,
          ac.signal,
        )
        if (ac.signal.aborted) return
        setResult(res)
        setPhase('review')
      } catch (err) {
        if (ac.signal.aborted) return
        setError(err instanceof AiRequestError && err.status === 429 ? `AI is rate limited (try again in ${err.retryAfter ?? 60}s).` : (err as Error).message)
        setPhase('error')
      }
    },
    [logEntry, findEntityByPath, openDocWithId],
  )

  const close = useCallback(() => {
    abortRef.current?.abort()
    setPhase('idle')
    setWaitS(0)
  }, [])

  const accept = useCallback(() => {
    const ed = edRef.current
    const patch = result?.patch
    if (!ed || !patch || !excerpt) return
    const { view } = ed
    const doc = view.state.doc
    // verify the lines we are about to replace are unchanged
    const expected = excerpt.lines.slice(patch.fromLine - excerpt.startLine, patch.toLine - excerpt.startLine + 1)
    const lastLine = Math.min(patch.toLine, doc.lines)
    const current = patch.toLine >= patch.fromLine && patch.fromLine <= doc.lines ? doc.sliceString(doc.line(patch.fromLine).from, doc.line(lastLine).to).split('\n') : []
    if (current.join('\n') !== expected.join('\n')) {
      setError('The file changed since the fix was proposed. Run it again.')
      setPhase('error')
      return
    }
    let from: number
    let to: number
    let insert = patch.newLines.join('\n')
    if (patch.toLine < patch.fromLine) {
      // pure insertion before line fromLine
      if (patch.fromLine > doc.lines) {
        from = to = doc.length
        insert = '\n' + insert
      } else {
        from = to = doc.line(patch.fromLine).from
        insert = insert + '\n'
      }
    } else {
      from = doc.line(patch.fromLine).from
      to = doc.line(lastLine).to
      if (patch.newLines.length === 0) {
        // deleting whole lines: also remove one line break
        if (to < doc.length) to += 1
        else if (from > 0) from -= 1
      }
    }
    view.dispatch({ changes: { from, to, insert }, userEvent: 'input.ai', selection: { anchor: from }, scrollIntoView: true })
    view.focus()
    close()
  }, [result, excerpt, close])

  if (!logEntry || logEntry.level !== 'error') return null

  const after = result?.patch && excerpt ? applyLinePatch(excerpt.lines, { ...result.patch, fromLine: result.patch.fromLine - excerpt.startLine + 1, toLine: result.patch.toLine - excerpt.startLine + 1 }) : null

  return (
    <>
      <OLTooltip id={`cloudleaf-ai-fix-${id ?? 'entry'}`} description="Fix with AI" overlayProps={{ placement: 'bottom' }}>
        <OLIconButton
          onClick={(e: React.MouseEvent) => {
            e.stopPropagation()
            void run(false)
          }}
          variant="ghost"
          icon="auto_fix_high"
          accessibilityLabel="Fix with AI"
          disabled={phase === 'loading'}
        />
      </OLTooltip>
      <OLModal show={phase !== 'idle'} onHide={close} size="lg" id="cloudleaf-ai-fix-modal">
        <OLModalHeader>
          <OLModalTitle>Fix compile error with AI</OLModalTitle>
        </OLModalHeader>
        <OLModalBody>
          <p className="small text-muted mb-2">
            {logEntry.file ? `${logEntry.file}${logEntry.line ? `:${logEntry.line}` : ''} — ` : ''}
            {logEntry.message}
          </p>
          {waitS > 0 && <AiNotice type="warning" content={`AI is rate limited — retrying in ${waitS}s…`} />}
          {phase === 'loading' && waitS === 0 && <p>Asking the AI for a fix…</p>}
          {phase === 'error' && error && <AiNotice type="error" content={error} />}
          {phase === 'review' && result && (
            <>
              {result.explanation && <AiNotice type="info" content={result.explanation} />}
              {after && excerpt ? (
                <AiDiffView before={excerpt.lines.join('\n')} after={after.join('\n')} />
              ) : (
                <>
                  <AiNotice type="warning" content="No safe patch could be built for the excerpt. Suggested text:" />
                  <pre style={{ whiteSpace: 'pre-wrap', fontSize: '0.85em' }}>{result.corrected.join('\n')}</pre>
                </>
              )}
            </>
          )}
        </OLModalBody>
        <OLModalFooter>
          <OLButton variant="secondary" onClick={close}>
            {phase === 'review' ? 'Reject' : 'Close'}
          </OLButton>
          {(phase === 'review' || phase === 'error') && (
            <OLButton variant="secondary" onClick={() => void run(true)}>
              Try again
            </OLButton>
          )}
          {phase === 'review' && result?.patch && (
            <OLButton variant="primary" onClick={accept}>
              Accept fix
            </OLButton>
          )}
        </OLModalFooter>
      </OLModal>
    </>
  )
}
