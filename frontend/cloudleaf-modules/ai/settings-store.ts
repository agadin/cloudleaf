/**
 * Client-side AI settings. The inline mode is stored server-side (`/api/cloudleaf/settings`,
 * key `aiInlineMode`; Settings → AI) with localStorage as a synchronous cache / offline fallback.
 */
import getMeta from '@/utils/meta'
import { AI_INLINE_MODES, DEFAULT_INLINE_MODE, type AiInlineMode } from './shared/protocol'

const KEY = 'cloudleaf.ai.inlineMode'
const SETTINGS_URL = '/api/cloudleaf/settings'
export const MODE_CHANGED_EVENT = 'cloudleaf-ai:mode-changed'

const isMode = (v: unknown): v is AiInlineMode => typeof v === 'string' && (AI_INLINE_MODES as string[]).includes(v)

function readLocal(): AiInlineMode | null {
  try {
    const v = window.localStorage.getItem(KEY)
    return isMode(v) ? v : null
  } catch {
    return null
  }
}

function writeLocal(mode: AiInlineMode) {
  try {
    window.localStorage.setItem(KEY, mode)
  } catch {
    // private mode / storage disabled: setting lasts for this page only
  }
}

let memoryMode: AiInlineMode | null = null
let synced = false

/** Fetch the server value once per page; adopt it if it differs from the local cache. */
function syncFromServer() {
  if (synced || typeof fetch !== 'function') return
  synced = true
  fetch(SETTINGS_URL, { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
    .then(res => (res.ok ? res.json() : null))
    .then((body: { settings?: { aiInlineMode?: unknown } } | null) => {
      const server = body?.settings?.aiInlineMode
      if (!isMode(server)) return
      if (server !== getInlineMode()) {
        memoryMode = server
        writeLocal(server)
        window.dispatchEvent(new CustomEvent(MODE_CHANGED_EVENT, { detail: server }))
      }
    })
    .catch(() => {
      // offline / not deployed: keep the local value
    })
}

export function getInlineMode(): AiInlineMode {
  syncFromServer()
  return memoryMode ?? readLocal() ?? DEFAULT_INLINE_MODE
}

export function setInlineMode(mode: AiInlineMode): void {
  memoryMode = mode
  writeLocal(mode)
  window.dispatchEvent(new CustomEvent(MODE_CHANGED_EVENT, { detail: mode }))
  let csrf: string | undefined
  try {
    csrf = getMeta('ol-csrfToken')
  } catch {
    csrf = undefined
  }
  fetch(SETTINGS_URL, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(csrf ? { 'X-Csrf-Token': csrf } : {}) },
    body: JSON.stringify({ aiInlineMode: mode }),
  }).catch(() => {
    // offline: localStorage keeps it; the next successful save wins
  })
}
