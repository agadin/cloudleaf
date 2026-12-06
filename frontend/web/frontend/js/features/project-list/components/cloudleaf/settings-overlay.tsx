/**
 * Cloudleaf settings as an overlay on the dashboard: the /settings view is loaded in a same-origin
 * iframe (`?embed=1`). Opens from any plain click on a link to /settings, or Cmd/Ctrl+, .
 * Close with ✕ / Esc / backdrop click. If anything was saved, the page reloads on close so
 * appearance changes (theme etc.) apply to the dashboard too.
 */
import { useCallback, useEffect, useRef, useState } from 'react'

export default function SettingsOverlay() {
  const [hash, setHash] = useState<string | null>(null)
  const saved = useRef(false)
  const frame = useRef<HTMLIFrameElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)

  const open = useCallback((h: string) => {
    returnFocus.current = document.activeElement as HTMLElement | null
    saved.current = false
    setHash(h)
  }, [])

  const close = useCallback(() => {
    setHash(null)
    if (saved.current) window.location.reload()
    else returnFocus.current?.focus?.()
  }, [])

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const a = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null
      if (!a || a.target === '_blank') return
      const url = new URL(a.href, window.location.href)
      if (url.origin !== window.location.origin || url.pathname !== '/settings') return
      e.preventDefault()
      open(url.hash)
    }
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault()
        open('')
      }
    }
    document.addEventListener('click', onClick)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', onClick)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => {
    if (hash === null) return
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin || e.source !== frame.current?.contentWindow) return
      if (e.data?.type === 'cl-settings-saved') saved.current = true
      if (e.data?.type === 'cl-settings-close') close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('message', onMessage)
    window.addEventListener('keydown', onKey)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('message', onMessage)
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = prevOverflow
    }
  }, [hash, close])

  if (hash === null) return null
  return (
    <div className="cl-settings-overlay" role="dialog" aria-modal="true" aria-label="Settings" onMouseDown={e => e.target === e.currentTarget && close()}>
      <div className="cl-settings-overlay-panel">
        <iframe
          ref={frame}
          title="Settings"
          src={`/settings?embed=1${hash}`}
          onLoad={() => frame.current?.contentWindow?.focus()}
        />
      </div>
    </div>
  )
}
