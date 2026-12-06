/**
 * AI chat panel (rail tab). Streams answers from POST /api/cloudleaf/ai/chat, keeps per-project
 * history in D1, and lets the user attach context chips: current file (around the cursor),
 * selection, project outline, last compile errors, and @referenced files.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import MaterialIcon from '@/shared/components/material-icon'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import RailPanelHeader from '@/features/ide-react/components/rail/rail-panel-header'
import { useProjectContext } from '@/shared/context/project-context'
import { useFileTreeData } from '@/shared/context/file-tree-data-context'
import { useFileTreePathContext } from '@/features/file-tree/contexts/file-tree-path'
import { useDetachCompileContext } from '@/shared/context/detach-compile-context'
import { AiRequestError, clearChats, deleteChat, getChatDetail, listChats, streamChat, withRateLimitRetry } from '../../api'
import { getActiveEditor, onEditorChange } from '../../editor-registry'
import { CHAT_CURSOR_MARKER, type ChatContextPayload, type ChatSummary } from '../../shared/protocol'
import MarkdownView from './markdown-view'
import { ensureChatStyles } from './styles'

interface UiMessage {
  key: string
  role: 'user' | 'assistant'
  content: string
  context?: string[]
  pending?: boolean
  thinking?: boolean
  error?: string
  meta?: string
}

interface Folder {
  docs?: Array<{ name: string }>
  folders?: Folder[]
}

interface Chips {
  file: boolean
  selection: boolean
  outline: boolean
  errors: boolean
}
const CHIPS_KEY = 'cloudleaf.ai.chatChips'
const DEFAULT_CHIPS: Chips = { file: true, selection: true, outline: false, errors: true }
// Small files are sent whole; big ones as a window around the cursor (the Worker trims to its token budget).
const WHOLE_FILE_MAX_CHARS = 40_000
const FILE_LINES_BEFORE = 250
const FILE_LINES_AFTER = 150

function loadChips(): Chips {
  try {
    return { ...DEFAULT_CHIPS, ...JSON.parse(localStorage.getItem(CHIPS_KEY) || '{}') }
  } catch {
    return DEFAULT_CHIPS
  }
}

let keySeq = 0
const nextKey = () => `m${++keySeq}`

function docPaths(folder: Folder | undefined, prefix = ''): string[] {
  if (!folder) return []
  const out: string[] = []
  for (const d of folder.docs ?? []) out.push(prefix + d.name)
  for (const f of folder.folders ?? []) out.push(...docPaths(f, `${prefix}${f.name}/`))
  return out
}

/** @refs typed in the message ("@main.tex", "@chapters/intro.tex"). Mirrors worker/src/ai/chat-prompt.ts extractFileRefs. */
function refsIn(message: string): string[] {
  const out = new Set<string>()
  for (const m of message.matchAll(/(?:^|[\s(])@(?:"([^"]+)"|([\w./-]+\.\w+|[\w-]+\/[\w./-]+))/g)) {
    const ref = (m[1] ?? m[2] ?? '').replace(/[.,;:]+$/, '')
    if (ref) out.add(ref)
  }
  return [...out]
}

function contextLabel(c: string): string {
  if (c.startsWith('file:')) return c.slice(5)
  if (c.startsWith('errors:')) return `${c.slice(7)} error${c.slice(7) === '1' ? '' : 's'}`
  return c
}

const SUGGESTIONS = [
  'Explain the compile errors and how to fix them',
  'Turn the selected list into a table',
  'Suggest a better structure for this section',
  'Write a figure environment for an image with caption and label',
]

/** File the answer at `idx` was written against: the current-file chip of the question before it. */
function answerPath(messages: UiMessage[], idx: number): string | null {
  for (let i = idx - 1; i >= 0; i--) {
    if (messages[i].role !== 'user') continue
    const f = messages[i].context?.find(c => c.startsWith('file:'))
    return f ? f.slice(5) : null
  }
  return null
}

function fmtDate(ms: number): string {
  const d = new Date(ms)
  const today = new Date()
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

export default function AiChatPanel() {
  ensureChatStyles()
  const { projectId } = useProjectContext()
  const { fileTreeData } = useFileTreeData()
  const { pathInFolder } = useFileTreePathContext()
  const { logEntries } = useDetachCompileContext()

  const [chats, setChats] = useState<ChatSummary[]>([])
  const [chatId, setChatId] = useState<string | null>(null)
  const [messages, setMessages] = useState<UiMessage[]>([])
  const [view, setView] = useState<'chat' | 'history'>('chat')
  const [input, setInput] = useState('')
  const [chips, setChips] = useState<Chips>(loadChips)
  const [busy, setBusy] = useState(false)
  const [waitS, setWaitS] = useState(0)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [editorInfo, setEditorInfo] = useState<{ path: string | null; selLines: number }>({ path: null, selLines: 0 })
  const [mention, setMention] = useState<{ query: string; start: number; index: number } | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const stickRef = useRef(true)

  const paths = useMemo(() => docPaths(fileTreeData as Folder | undefined), [fileTreeData])
  const currentPath = useCallback(() => {
    const ed = getActiveEditor()
    return ed ? (ed.docId && pathInFolder(ed.docId)) || ed.docName : null
  }, [pathInFolder])
  const errors = logEntries?.errors ?? []

  useEffect(() => {
    localStorage.setItem(CHIPS_KEY, JSON.stringify(chips))
  }, [chips])

  // ---- track the active editor (file name + selection size for the chips) ----
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null
    const read = () => {
      t = null
      const ed = getActiveEditor()
      if (!ed) return setEditorInfo({ path: null, selLines: 0 })
      const { state } = ed.view
      const sel = state.selection.main
      const selLines = sel.empty ? 0 : state.doc.lineAt(sel.to).number - state.doc.lineAt(sel.from).number + 1
      const path = (ed.docId && pathInFolder(ed.docId)) || ed.docName
      setEditorInfo(prev => (prev.path === path && prev.selLines === selLines ? prev : { path, selLines }))
    }
    read()
    const off = onEditorChange(() => {
      if (!t) t = setTimeout(read, 150)
    })
    return () => {
      off()
      if (t) clearTimeout(t)
    }
  }, [pathInFolder])

  // ---- history ----
  const openChat = useCallback(async (id: string) => {
    setLoadError(null)
    try {
      const d = await getChatDetail(id)
      setChatId(id)
      setMessages(d.messages.map(m => ({ key: `db${m.id}`, role: m.role, content: m.content, context: m.context })))
      setView('chat')
      stickRef.current = true
    } catch (err) {
      setLoadError((err as Error).message)
    }
  }, [])

  const refreshChats = useCallback(async () => {
    try {
      const r = await listChats(projectId)
      setChats(r.chats)
      return r.chats
    } catch (err) {
      setLoadError((err as Error).message)
      return []
    }
  }, [projectId])

  useEffect(() => {
    void refreshChats().then(list => {
      if (list[0]) void openChat(list[0].id)
    })
  }, [refreshChats, openChat])

  const newChat = useCallback(() => {
    abortRef.current?.abort()
    setChatId(null)
    setMessages([])
    setView('chat')
    setTimeout(() => inputRef.current?.focus(), 0)
  }, [])

  const removeChat = useCallback(
    async (id: string) => {
      await deleteChat(id).catch(() => {})
      if (id === chatId) newChat()
      void refreshChats()
    },
    [chatId, newChat, refreshChats],
  )

  const clearAll = useCallback(async () => {
    if (!window.confirm('Delete all AI chats of this project?')) return
    await clearChats(projectId).catch(() => {})
    newChat()
    setChats([])
  }, [projectId, newChat])

  // ---- auto-scroll while streaming (unless the user scrolled up) ----
  useEffect(() => {
    const el = scrollRef.current
    if (el && stickRef.current) el.scrollTop = el.scrollHeight
  }, [messages])

  // ---- context payload ----
  const buildContext = useCallback(
    (message: string): ChatContextPayload => {
      const ctx: ChatContextPayload = {}
      const ed = getActiveEditor()
      if (ed) {
        const { state } = ed.view
        const sel = state.selection.main
        const path = (ed.docId && pathInFolder(ed.docId)) || ed.docName || 'current file'
        if (chips.file) {
          const line = state.doc.lineAt(sel.head)
          const whole = state.doc.length <= WHOLE_FILE_MAX_CHARS
          const a = state.doc.line(whole ? 1 : Math.max(1, line.number - FILE_LINES_BEFORE))
          const b = state.doc.line(whole ? state.doc.lines : Math.min(state.doc.lines, line.number + FILE_LINES_AFTER))
          ctx.file = {
            path,
            text: state.sliceDoc(a.from, sel.head) + CHAT_CURSOR_MARKER + state.sliceDoc(sel.head, b.to),
            startLine: a.number,
            totalLines: state.doc.lines,
          }
        }
        if (chips.selection && !sel.empty) {
          ctx.selection = {
            path,
            text: state.sliceDoc(sel.from, sel.to),
            fromLine: state.doc.lineAt(sel.from).number,
            toLine: state.doc.lineAt(sel.to).number,
          }
        }
      }
      if (chips.outline) ctx.outline = true
      if (chips.errors && errors.length) {
        ctx.errors = errors.slice(0, 10).map(e => ({
          file: e.file,
          line: e.line ?? undefined,
          message: e.message ?? String(e.raw ?? '').slice(0, 300),
          content: e.content ? String(e.content).slice(0, 400) : undefined,
        }))
      }
      const refs = refsIn(message)
      if (refs.length) ctx.files = refs
      return ctx
    },
    [chips, errors, pathInFolder],
  )

  // ---- send ----
  const send = useCallback(
    async (textArg?: string) => {
      const message = (textArg ?? input).trim()
      if (!message || busy) return
      setInput('')
      setMention(null)
      if (inputRef.current) inputRef.current.style.height = ''
      const context = buildContext(message)
      const userKey = nextKey()
      const botKey = nextKey()
      setMessages(ms => [...ms, { key: userKey, role: 'user', content: message }, { key: botKey, role: 'assistant', content: '', pending: true, thinking: true }])
      stickRef.current = true
      const patchBot = (p: Partial<UiMessage> | ((m: UiMessage) => Partial<UiMessage>)) =>
        setMessages(ms => ms.map(m => (m.key === botKey ? { ...m, ...(typeof p === 'function' ? p(m) : p) } : m)))
      const ac = new AbortController()
      abortRef.current = ac
      setBusy(true)
      let started = false
      const startedAt = performance.now()
      try {
        const done = await withRateLimitRetry(
          async () => {
            try {
              return await streamChat(
                { projectId, chatId: chatId ?? undefined, message, context },
                ev => {
                  if (ev.type === 'start') {
                    started = true
                    setChatId(ev.chatId)
                    setMessages(ms => ms.map(m => (m.key === userKey ? { ...m, context: ev.contextUsed } : m)))
                    if (!chatId) void refreshChats()
                  } else if (ev.type === 'thinking') patchBot({ thinking: true })
                  else if (ev.type === 'delta') patchBot(m => ({ content: m.content + ev.text, thinking: false }))
                },
                ac.signal,
              )
            } catch (err) {
              // a 429 after the answer started must not be retried (the question is already stored)
              if (started && err instanceof AiRequestError && err.status === 429) throw new AiRequestError(err.message, 503)
              throw err
            }
          },
          setWaitS,
          ac.signal,
        )
        const secs = ((performance.now() - startedAt) / 1000).toFixed(1)
        patchBot({
          content: done.text,
          pending: false,
          thinking: false,
          meta: `${done.usage.inputTokens.toLocaleString()} in · ${done.usage.outputTokens.toLocaleString()} out · ${secs}s`,
        })
      } catch (err) {
        if (ac.signal.aborted) {
          patchBot(m => ({ pending: false, thinking: false, content: m.content ? m.content + '\n\n*(stopped)*' : '', error: m.content ? undefined : 'Stopped.' }))
        } else {
          const msg =
            err instanceof AiRequestError && err.status === 429
              ? `The AI is rate limited (20 requests/min). Try again in ${err.retryAfter ?? 60}s.`
              : (err as Error).message
          patchBot({ pending: false, thinking: false, error: msg })
        }
      } finally {
        setBusy(false)
        setWaitS(0)
        if (abortRef.current === ac) abortRef.current = null
      }
    },
    [input, busy, buildContext, projectId, chatId, refreshChats],
  )

  const stop = useCallback(() => abortRef.current?.abort(), [])
  useEffect(() => () => abortRef.current?.abort(), [])

  // ---- @mention autocomplete ----
  const mentionMatches = useMemo(() => {
    if (!mention) return []
    const q = mention.query.toLowerCase()
    return paths.filter(p => p.toLowerCase().includes(q)).slice(0, 8)
  }, [mention, paths])

  const updateMention = (value: string, caret: number) => {
    const m = value.slice(0, caret).match(/(?:^|\s)@([\w./-]*)$/)
    setMention(m ? { query: m[1], start: caret - m[1].length, index: 0 } : null)
  }

  const pickMention = (path: string) => {
    if (!mention) return
    const el = inputRef.current
    const caret = el?.selectionStart ?? input.length
    const ref = /\s/.test(path) ? `"${path}"` : path
    const next = input.slice(0, mention.start) + ref + ' ' + input.slice(caret)
    setInput(next)
    setMention(null)
    setTimeout(() => {
      const pos = mention.start + ref.length + 1
      el?.focus()
      el?.setSelectionRange(pos, pos)
    }, 0)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention && mentionMatches.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const d = e.key === 'ArrowDown' ? 1 : -1
        setMention({ ...mention, index: (mention.index + d + mentionMatches.length) % mentionMatches.length })
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pickMention(mentionMatches[mention.index] ?? mentionMatches[0])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setMention(null)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void send()
    }
  }

  const refs = useMemo(() => refsIn(input), [input])
  const toggle = (k: keyof Chips) => setChips(c => ({ ...c, [k]: !c[k] }))

  const headerActions = (
    <>
      <OLTooltip id="cl-ai-chat-history" description={view === 'history' ? 'Back to chat' : 'Chat history'} overlayProps={{ placement: 'bottom' }}>
        <OLIconButton
          onClick={() => {
            if (view === 'chat') void refreshChats()
            setView(v => (v === 'chat' ? 'history' : 'chat'))
          }}
          className="rail-panel-header-button-subdued"
          icon={view === 'history' ? 'chat' : 'history'}
          accessibilityLabel="Chat history"
          size="sm"
        />
      </OLTooltip>
      <OLTooltip id="cl-ai-chat-new" description="New chat" overlayProps={{ placement: 'bottom' }}>
        <OLIconButton onClick={newChat} className="rail-panel-header-button-subdued" icon="add_comment" accessibilityLabel="New chat" size="sm" />
      </OLTooltip>
    </>
  )

  return (
    <div className="cl-ai-chat" data-testid="cloudleaf-ai-chat">
      <RailPanelHeader
        title={
          <span className="cl-ai-chat-title">
            <MaterialIcon type="smart_toy" />
            AI assistant
          </span>
        }
        actions={headerActions}
      />
      {view === 'history' ? (
        <>
          <div className="cl-ai-history" role="list" aria-label="AI chats">
            {chats.length === 0 && <div className="cl-ai-empty">No saved chats for this project yet.</div>}
            {chats.map(c => (
              <div
                key={c.id}
                role="listitem"
                className={`cl-ai-history-item${c.id === chatId ? ' active' : ''}`}
                onClick={() => void openChat(c.id)}
                title={c.title}
              >
                <span className="cl-ai-history-title">{c.title || 'Untitled chat'}</span>
                <span className="cl-ai-history-date">{fmtDate(c.updatedAt)}</span>
                <OLIconButton
                  onClick={e => {
                    e.stopPropagation()
                    void removeChat(c.id)
                  }}
                  variant="ghost"
                  icon="delete"
                  accessibilityLabel="Delete chat"
                  size="sm"
                />
              </div>
            ))}
          </div>
          <div className="cl-ai-history-foot">
            <button type="button" className="cl-ai-code-btn" onClick={newChat}>
              <MaterialIcon type="add" /> New chat
            </button>
            <button type="button" className="cl-ai-code-btn" disabled={!chats.length} onClick={() => void clearAll()}>
              <MaterialIcon type="delete_sweep" /> Clear all
            </button>
          </div>
        </>
      ) : (
        <>
          <div
            className="cl-ai-chat-scroll"
            ref={scrollRef}
            onScroll={e => {
              const el = e.currentTarget
              stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
            }}
          >
            {loadError && <div className="cl-ai-note error">{loadError}</div>}
            {messages.length === 0 ? (
              <div className="cl-ai-empty">
                <MaterialIcon type="smart_toy" />
                <h5>Ask about your document</h5>
                <div>The AI sees the chips you enable below. Type @ to reference another file.</div>
                <div className="cl-ai-suggestions">
                  {SUGGESTIONS.map(s => (
                    <button key={s} type="button" className="cl-ai-suggestion" onClick={() => void send(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m, idx) => (
                <div key={m.key} className={`cl-ai-msg cl-ai-msg-${m.role}`} data-role={m.role}>
                  <div className="cl-ai-bubble">
                    {m.role === 'user' ? (
                      m.content
                    ) : (
                      <MarkdownView text={m.content} streaming={!!m.pending} diffContext={() => ({ path: answerPath(messages, idx), currentPath: currentPath() })} />
                    )}
                    {m.role === 'assistant' && m.pending && m.thinking && !m.content && (
                      <span className="cl-ai-thinking">
                        <span className="cl-ai-dot" /> {waitS > 0 ? `Rate limited — retrying in ${waitS}s…` : 'Thinking…'}
                      </span>
                    )}
                    {m.error && <div className="cl-ai-note error">{m.error}</div>}
                  </div>
                  {m.role === 'user' && m.context && m.context.length > 0 && (
                    <div className="cl-ai-meta">
                      {m.context.map(c => (
                        <span key={c} className="cl-ai-meta-chip">
                          {contextLabel(c)}
                        </span>
                      ))}
                    </div>
                  )}
                  {m.meta && <div className="cl-ai-meta">{m.meta}</div>}
                </div>
              ))
            )}
          </div>
          <div className="cl-ai-composer">
            {mention && mentionMatches.length > 0 && (
              <div className="cl-ai-mention" role="listbox" aria-label="Files">
                {mentionMatches.map((p, i) => (
                  <button
                    key={p}
                    type="button"
                    role="option"
                    aria-selected={i === mention.index}
                    className={i === mention.index ? 'active' : ''}
                    onMouseDown={e => {
                      e.preventDefault()
                      pickMention(p)
                    }}
                  >
                    {p}
                  </button>
                ))}
              </div>
            )}
            <div className="cl-ai-chips" aria-label="Context">
              <button type="button" className={`cl-ai-chip${chips.file ? ' on' : ''}`} onClick={() => toggle('file')} aria-pressed={chips.file} title="Current file around the cursor">
                <MaterialIcon type="description" />
                <span className="cl-ai-chip-label">{editorInfo.path ?? 'Current file'}</span>
              </button>
              {editorInfo.selLines > 0 && (
                <button type="button" className={`cl-ai-chip${chips.selection ? ' on' : ''}`} onClick={() => toggle('selection')} aria-pressed={chips.selection} title="The selected text">
                  <MaterialIcon type="select" />
                  <span className="cl-ai-chip-label">
                    Selection ({editorInfo.selLines} line{editorInfo.selLines === 1 ? '' : 's'})
                  </span>
                </button>
              )}
              <button type="button" className={`cl-ai-chip${chips.outline ? ' on' : ''}`} onClick={() => toggle('outline')} aria-pressed={chips.outline} title="Headings and \input structure of every file">
                <MaterialIcon type="toc" />
                <span className="cl-ai-chip-label">Project outline</span>
              </button>
              {errors.length > 0 && (
                <button type="button" className={`cl-ai-chip${chips.errors ? ' on' : ''}`} onClick={() => toggle('errors')} aria-pressed={chips.errors} title="Errors from the last compile">
                  <MaterialIcon type="error" />
                  <span className="cl-ai-chip-label">
                    {errors.length} compile error{errors.length === 1 ? '' : 's'}
                  </span>
                </button>
              )}
              {refs.map(r => {
                const ok = paths.includes(r) || paths.some(p => p.endsWith('/' + r) || p.split('/').pop() === r)
                return (
                  <span key={r} className={`cl-ai-chip on ref${ok ? '' : ' missing'}`} title={ok ? 'Referenced file' : 'No such file in the project'}>
                    <MaterialIcon type="alternate_email" />
                    <span className="cl-ai-chip-label">{r}</span>
                  </span>
                )
              })}
            </div>
            <div className="cl-ai-input-wrap">
              <textarea
                ref={inputRef}
                className="cl-ai-input"
                rows={2}
                placeholder="Ask the AI… (@ to add a file)"
                aria-label="Message the AI"
                value={input}
                onChange={e => {
                  setInput(e.target.value)
                  updateMention(e.target.value, e.target.selectionStart ?? e.target.value.length)
                  e.target.style.height = 'auto'
                  e.target.style.height = `${Math.min(180, e.target.scrollHeight)}px`
                }}
                onKeyDown={onKeyDown}
                onBlur={() => setTimeout(() => setMention(null), 150)}
              />
              <div className="cl-ai-input-foot">
                <span>Enter to send · Shift+Enter for a new line</span>
                {busy ? (
                  <button type="button" className="cl-ai-send" onClick={stop} aria-label="Stop generating" title="Stop">
                    <MaterialIcon type="stop" />
                  </button>
                ) : (
                  <button type="button" className="cl-ai-send" onClick={() => void send()} disabled={!input.trim()} aria-label="Send" title="Send">
                    <MaterialIcon type="arrow_upward" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
