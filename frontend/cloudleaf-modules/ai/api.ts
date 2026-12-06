/** Browser client for /api/cloudleaf/ai/* (fetch + AbortController; SSE parsing for /command and /chat). */
import getMeta from '@/utils/meta'
import {
  AI_BASE,
  type ChatDetailResponse,
  type ChatEvent,
  type ChatListResponse,
  type ChatRequest,
  type CommandEvent,
  type CommandRequest,
  type CompleteRequest,
  type CompleteResponse,
  type FixErrorRequest,
  type FixErrorResponse,
  type RateLimitedBody,
  type UsageResponse,
} from './shared/protocol'

export class AiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter?: number,
  ) {
    super(message)
    this.name = 'AiRequestError'
  }
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' }
  try {
    const csrf = getMeta('ol-csrfToken')
    if (csrf) h['X-Csrf-Token'] = csrf
  } catch {
    // meta tag missing in tests / detached windows
  }
  return h
}

async function toError(res: Response): Promise<AiRequestError> {
  let body: Partial<RateLimitedBody> & { message?: string; error?: string } = {}
  try {
    body = await res.json()
  } catch {
    // non-JSON error
  }
  const retryAfter = body.retryAfter ?? (Number(res.headers.get('Retry-After')) || undefined)
  const msg =
    res.status === 429
      ? body.message || 'AI is rate limited.'
      : body.message || body.error || `AI request failed (${res.status})`
  return new AiRequestError(msg, res.status, retryAfter)
}

async function postJson<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${AI_BASE}/${path}`, { method: 'POST', headers: headers(), body: JSON.stringify(body), signal, credentials: 'same-origin' })
  if (!res.ok) throw await toError(res)
  return (await res.json()) as T
}

export function requestCompletion(req: CompleteRequest, signal?: AbortSignal): Promise<CompleteResponse> {
  return postJson<CompleteResponse>('complete', req, signal)
}

export function requestFix(req: FixErrorRequest, signal?: AbortSignal): Promise<FixErrorResponse> {
  return postJson<FixErrorResponse>('fix-error', req, signal)
}

export async function fetchUsage(signal?: AbortSignal): Promise<UsageResponse> {
  const res = await fetch(`${AI_BASE}/usage`, { headers: headers(), signal, credentials: 'same-origin' })
  if (!res.ok) throw await toError(res)
  return (await res.json()) as UsageResponse
}

/** Read `data: <json>\n\n` events from a fetch Response body. */
async function readSse<E extends { type: string }>(res: Response, onEvent: (ev: E) => void): Promise<void> {
  if (!res.body) throw new AiRequestError('Empty AI response.', 502)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (value) buf += dec.decode(value, { stream: true })
    let idx: number
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      const line = block.split('\n').find(l => l.startsWith('data:'))
      if (!line) continue
      let ev: E
      try {
        ev = JSON.parse(line.slice(5).trim())
      } catch {
        continue
      }
      onEvent(ev)
    }
    if (done) break
  }
}

/** Stream a palette command; calls onEvent for every SSE event. Resolves with the final text. */
export async function streamCommand(req: CommandRequest, onEvent: (ev: CommandEvent) => void, signal?: AbortSignal): Promise<string> {
  const res = await fetch(`${AI_BASE}/command`, {
    method: 'POST',
    headers: { ...headers(), Accept: 'text/event-stream' },
    body: JSON.stringify(req),
    signal,
    credentials: 'same-origin',
  })
  if (!res.ok || !res.body) throw await toError(res)
  let final: string | null = null
  let error: AiRequestError | null = null
  await readSse<CommandEvent>(res, ev => {
    onEvent(ev)
    if (ev.type === 'done') final = ev.text
    if (ev.type === 'error') error = new AiRequestError(ev.message, ev.status, ev.retryAfter)
  })
  // (callbacks assign these; re-read through casts so TS does not keep the `null` narrowing)
  const err = error as AiRequestError | null
  const text = final as string | null
  if (err) throw err
  if (text === null) throw new AiRequestError('The AI response ended unexpectedly.', 502)
  return text
}

/** Stream a chat answer (POST /chat). Resolves with the `done` event. */
export async function streamChat(req: ChatRequest, onEvent: (ev: ChatEvent) => void, signal?: AbortSignal): Promise<Extract<ChatEvent, { type: 'done' }>> {
  const res = await fetch(`${AI_BASE}/chat`, {
    method: 'POST',
    headers: { ...headers(), Accept: 'text/event-stream' },
    body: JSON.stringify(req),
    signal,
    credentials: 'same-origin',
  })
  if (!res.ok || !res.body) throw await toError(res)
  let final: Extract<ChatEvent, { type: 'done' }> | null = null
  let error: AiRequestError | null = null
  await readSse<ChatEvent>(res, ev => {
    onEvent(ev)
    if (ev.type === 'done') final = ev
    if (ev.type === 'error') error = new AiRequestError(ev.message, ev.status, ev.retryAfter)
  })
  const err = error as AiRequestError | null
  const done = final as Extract<ChatEvent, { type: 'done' }> | null
  if (err) throw err
  if (!done) throw new AiRequestError('The AI response ended unexpectedly.', 502)
  return done
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${AI_BASE}/${path}`, { headers: headers(), signal, credentials: 'same-origin' })
  if (!res.ok) throw await toError(res)
  return (await res.json()) as T
}

export function listChats(projectId: string, signal?: AbortSignal): Promise<ChatListResponse> {
  return getJson<ChatListResponse>(`chats?projectId=${encodeURIComponent(projectId)}`, signal)
}

export function getChatDetail(chatId: string, signal?: AbortSignal): Promise<ChatDetailResponse> {
  return getJson<ChatDetailResponse>(`chats/${encodeURIComponent(chatId)}`, signal)
}

async function del(path: string): Promise<void> {
  const res = await fetch(`${AI_BASE}/${path}`, { method: 'DELETE', headers: headers(), credentials: 'same-origin' })
  if (!res.ok && res.status !== 404) throw await toError(res)
}

export function deleteChat(chatId: string): Promise<void> {
  return del(`chats/${encodeURIComponent(chatId)}`)
}

export function clearChats(projectId: string): Promise<void> {
  return del(`chats?projectId=${encodeURIComponent(projectId)}`)
}

/** Retry helper for user-initiated calls: waits out 429s (up to `maxWaitS` total), reporting the countdown. */
export async function withRateLimitRetry<T>(
  fn: () => Promise<T>,
  onWait: (secondsLeft: number) => void,
  signal?: AbortSignal,
  maxWaitS = 90,
): Promise<T> {
  let waited = 0
  for (;;) {
    try {
      return await fn()
    } catch (err) {
      if (!(err instanceof AiRequestError) || err.status !== 429) throw err
      const wait = Math.max(1, err.retryAfter ?? 5)
      if (waited + wait > maxWaitS) throw err
      for (let s = wait; s > 0; s--) {
        if (signal?.aborted) throw err
        onWait(s)
        await new Promise(r => setTimeout(r, 1000))
      }
      waited += wait
      onWait(0)
    }
  }
}
