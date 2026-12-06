/**
 * Wire protocol between the Cloudleaf AI frontend module and worker/src/ai (aiApp).
 * Pure types/constants only — imported by both the Worker and the webpack build.
 */

export const AI_BASE = '/api/cloudleaf/ai'

/** Inline suggestion mode (persisted client-side in localStorage). */
export type AiInlineMode = 'off' | 'code-math' | 'everywhere'
export const AI_INLINE_MODES: AiInlineMode[] = ['off', 'code-math', 'everywhere']
export const DEFAULT_INLINE_MODE: AiInlineMode = 'code-math'

/** Context classification of the cursor position. */
export type ContextKind = 'math' | 'tabular' | 'tikz' | 'preamble' | 'macro-def' | 'code' | 'prose'

export interface CompleteRequest {
  prefix: string
  suffix: string
  /** User macro definitions (\newcommand etc.), newline separated. */
  macros?: string
  packages?: string[]
  contextKind?: ContextKind
  /** Innermost environment name, if any (e.g. "align*"). */
  env?: string
  mode: AiInlineMode
  /** True for the manual trigger key: honoured even in mode "off". */
  manual?: boolean
  docName?: string
  projectId?: string
}

export interface UsageNumbers {
  inputTokens: number
  outputTokens: number
}

export interface CompleteResponse {
  completion: string
  cached: boolean
  model: string
  usage: UsageNumbers
}

export type CommandPreset = 'table' | 'align' | 'fix' | 'free'

export interface CommandRequest {
  preset?: CommandPreset
  /** Free-form instruction (required for preset "free", optional extra for others). */
  instruction?: string
  /** Selected text to replace; empty = insert at cursor. */
  selection: string
  before: string
  after: string
  macros?: string
  packages?: string[]
  docName?: string
  projectId?: string
}

/** Server-sent events emitted by POST /command (each as `data: <json>\n\n`). */
export type CommandEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; text: string; usage: UsageNumbers; model: string }
  | { type: 'error'; status: number; message: string; retryAfter?: number }

export interface FixErrorRequest {
  error: { message: string; content?: string; file?: string; line?: number }
  /** Source excerpt around the error. startLine is the 1-based document line of lines[0]. */
  excerpt: { startLine: number; lines: string[] }
  macros?: string
  packages?: string[]
  docName?: string
  projectId?: string
  /** Bypass AI Gateway cache (user pressed "try again"). */
  retry?: boolean
}

/** Replace document lines [fromLine, toLine] (1-based, inclusive; toLine = fromLine - 1 means pure insertion) with newLines. */
export interface LinePatch {
  fromLine: number
  toLine: number
  newLines: string[]
}

export interface FixErrorResponse {
  explanation: string
  patch: LinePatch | null
  /** Full corrected excerpt as returned by the model (after cleaning). */
  corrected: string[]
  model: string
  usage: UsageNumbers
}

export interface UsageBucket {
  requests: number
  cacheHits: number
  rateLimited: number
  inputTokens: number
  outputTokens: number
  /** Estimated cost in USD. */
  usd: number
  /** Billed requests whose cost is unknown (model missing from the price table): tokens only. */
  unpricedRequests?: number
}

export interface UsageResponse {
  day: string // YYYY-MM-DD (UTC)
  month: string // YYYY-MM
  today: UsageBucket
  thisMonth: UsageBucket
  /** `provider` is set for non-Workers-AI rows (openai / anthropic). */
  byModel: Array<{ model: string; provider?: string; today: UsageBucket; thisMonth: UsageBucket }>
  models: { inline: string; smart: string }
}

export interface RateLimitedBody {
  error: 'rate_limited'
  scope: 'user' | 'upstream'
  retryAfter: number // seconds
  message: string
}

// ---------------- AI chat panel (POST /chat, /chats) ----------------

/** Marker the client puts at the cursor position inside `ChatContextPayload.file.text`. */
export const CHAT_CURSOR_MARKER = '<<CURSOR>>'

export interface ChatCompileError {
  file?: string
  line?: number
  message: string
  content?: string
}

/** Context chips the user attached to a chat message (all optional). */
export interface ChatContextPayload {
  /** Current file, trimmed around the cursor by the client (contains CHAT_CURSOR_MARKER when the cursor is inside). */
  file?: { path: string; text: string; startLine: number; totalLines?: number }
  selection?: { path?: string; text: string; fromLine: number; toLine: number }
  /** Ask the server to include an outline (headings per file) of the whole project. */
  outline?: boolean
  /** Last compile errors (from the PDF log). */
  errors?: ChatCompileError[]
  /** Project-relative paths referenced with @filename; resolved server-side from the live docs. */
  files?: string[]
}

export interface ChatRequest {
  projectId: string
  /** Omit to start a new conversation. */
  chatId?: string
  message: string
  context?: ChatContextPayload
}

/** Server-sent events emitted by POST /chat (each as `data: <json>\n\n`). */
export type ChatEvent =
  | { type: 'start'; chatId: string; title: string; userMessageId: number; contextUsed: string[] }
  | { type: 'thinking' }
  | { type: 'delta'; text: string }
  | { type: 'done'; text: string; messageId: number; usage: UsageNumbers; model: string; ms: number }
  | { type: 'error'; status: number; message: string; retryAfter?: number }

export interface ChatSummary {
  id: string
  title: string
  createdAt: number
  updatedAt: number
}

export interface ChatMessageView {
  id: number
  role: 'user' | 'assistant'
  content: string
  /** Labels of the context chips that were attached (user messages). */
  context?: string[]
  model?: string
  createdAt: number
}

export interface ChatListResponse {
  chats: ChatSummary[]
}

export interface ChatDetailResponse {
  chat: ChatSummary
  messages: ChatMessageView[]
}
