/**
 * Renders a chat answer: Markdown AST → React elements (text is always rendered as text nodes,
 * never as HTML). LaTeX code blocks get light syntax colouring and editor actions.
 */
import { Fragment, memo, useMemo, useState, type ReactNode } from 'react'
import MaterialIcon from '@/shared/components/material-icon'
import { parseBlocks, tokenizeLatex, type Block, type Inline } from '../../shared/markdown'
import AiDiffView from '../diff-view'
import { ApplyError, applyDiff, insertAtCursor, planDiff, replaceSelection, type DiffHint, type DiffPlan } from './editor-actions'

function renderInline(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text':
        return <Fragment key={i}>{n.v}</Fragment>
      case 'code':
        return <code key={i}>{n.v}</code>
      case 'math':
        return (
          <span key={i} className="cl-ai-math">
            {n.v}
          </span>
        )
      case 'strong':
        return <strong key={i}>{renderInline(n.c)}</strong>
      case 'em':
        return <em key={i}>{renderInline(n.c)}</em>
      case 'link':
        return (
          <a key={i} href={n.href} target="_blank" rel="noopener noreferrer nofollow">
            {renderInline(n.c)}
          </a>
        )
      case 'br':
        return <br key={i} />
      default:
        return null
    }
  })
}

const LATEX_LANGS = new Set(['', 'latex', 'tex', 'bibtex', 'bib', 'sty', 'cls'])

function LatexCode({ text }: { text: string }) {
  const toks = useMemo(() => tokenizeLatex(text), [text])
  return (
    <>
      {toks.map((t, i) =>
        t.k === 'text' ? (
          <Fragment key={i}>{t.v}</Fragment>
        ) : (
          <span key={i} className={`cl-ai-tok-${t.k}`}>
            {t.v}
          </span>
        ),
      )}
    </>
  )
}

interface CodeBlockProps {
  lang: string
  text: string
  closed: boolean
  streaming: boolean
  lines?: { from: number; to: number }
  /** Resolves file paths for diff hints (answer's file vs. the file open now). */
  diffContext?: () => Omit<DiffHint, 'lines'>
}

function CodeBlock({ lang, text, closed, streaming, lines, diffContext }: CodeBlockProps) {
  const [plan, setPlan] = useState<DiffPlan | null>(null)
  const [note, setNote] = useState<{ error: boolean; text: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const isLatex = LATEX_LANGS.has(lang)
  const ready = closed || !streaming
  const run = (fn: () => void, ok?: string) => {
    try {
      fn()
      setNote(ok ? { error: false, text: ok } : null)
    } catch (err) {
      setNote({ error: true, text: err instanceof ApplyError ? err.message : String((err as Error)?.message ?? err) })
    }
  }
  return (
    <div className="cl-ai-code">
      <div className="cl-ai-code-head">
        <span className="cl-ai-code-lang">
          {lang || 'latex'}
          {lines ? ` · lines ${lines.from}–${lines.to}` : ''}
        </span>
        {isLatex && (
          <>
            <button type="button" className="cl-ai-code-btn" disabled={!ready} title="Insert at the cursor" onClick={() => run(() => insertAtCursor(text), 'Inserted at the cursor.')}>
              <MaterialIcon type="input" />
              <span className="cl-ai-btn-label">Insert</span>
            </button>
            <button type="button" className="cl-ai-code-btn" disabled={!ready} title="Replace the selected text" onClick={() => run(() => replaceSelection(text), 'Replaced the selection.')}>
              <MaterialIcon type="find_replace" />
              <span className="cl-ai-btn-label">Replace</span>
            </button>
            <button
              type="button"
              className="cl-ai-code-btn primary"
              disabled={!ready}
              title="Preview the change as a diff, then apply it"
              onClick={() =>
                run(() => {
                  const p = planDiff(text, { lines, ...(diffContext?.() ?? {}) })
                  if (p.before === p.after) throw new ApplyError(`No changes: ${p.label} already match this block.`)
                  setPlan(p)
                })
              }
            >
              <MaterialIcon type="difference" />
              <span className="cl-ai-btn-label">Apply as diff</span>
            </button>
          </>
        )}
        <button
          type="button"
          className="cl-ai-code-btn"
          title="Copy"
          aria-label="Copy code"
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }}
        >
          <MaterialIcon type={copied ? 'check' : 'content_copy'} />
        </button>
      </div>
      <pre>{isLatex ? <LatexCode text={text} /> : text}</pre>
      {plan && (
        <div className="cl-ai-diff-box">
          <span className="cl-ai-diff-label">Proposed change to {plan.label}</span>
          <AiDiffView before={plan.before} after={plan.after} maxHeight={260} />
          <div className="cl-ai-diff-actions">
            <button type="button" className="cl-ai-code-btn" onClick={() => setPlan(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="cl-ai-code-btn primary"
              onClick={() =>
                run(() => {
                  applyDiff(plan)
                  setPlan(null)
                }, 'Applied.')
              }
            >
              <MaterialIcon type="check" />
              Accept
            </button>
          </div>
        </div>
      )}
      {note && <div className={`cl-ai-note${note.error ? ' error' : ''}`}>{note.text}</div>}
    </div>
  )
}

function renderBlock(b: Block, i: number, streaming: boolean, diffContext?: CodeBlockProps['diffContext']): ReactNode {
  switch (b.t) {
    case 'code':
      return <CodeBlock key={i} lang={b.lang} text={b.text} closed={b.closed} streaming={streaming} lines={b.lines} diffContext={diffContext} />
    case 'math':
      return (
        <span key={i} className="cl-ai-math cl-ai-math-block">
          {b.text}
        </span>
      )
    case 'heading': {
      const H = `h${Math.min(6, b.level + 2)}` as 'h3'
      return <H key={i}>{renderInline(b.c)}</H>
    }
    case 'list':
      return b.ordered ? (
        <ol key={i} start={b.start}>
          {b.items.map((it, j) => (
            <li key={j}>{renderInline(it)}</li>
          ))}
        </ol>
      ) : (
        <ul key={i}>
          {b.items.map((it, j) => (
            <li key={j}>{renderInline(it)}</li>
          ))}
        </ul>
      )
    case 'quote':
      return <blockquote key={i}>{renderInline(b.c)}</blockquote>
    case 'hr':
      return <hr key={i} />
    case 'p':
      return <p key={i}>{renderInline(b.c)}</p>
    default:
      return null
  }
}

function MarkdownView({ text, streaming = false, diffContext }: { text: string; streaming?: boolean; diffContext?: CodeBlockProps['diffContext'] }) {
  const blocks = useMemo(() => parseBlocks(text), [text])
  return <div className="cl-ai-md">{blocks.map((b, i) => renderBlock(b, i, streaming, diffContext))}</div>
}

export default memo(MarkdownView)
