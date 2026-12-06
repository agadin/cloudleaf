// Cloudleaf addition (not upstream): renders page 1 of a template's PDF with
// pdf.js into a <canvas>. Replaces the <img> thumbnails/previews that upstream
// gets from filestore's ImageMagick conversion, which Workers can't run.
// See frontend/PATCHES.md.
import { useEffect, useRef, useState } from 'react'
import { debugConsole } from '@/utils/debugging'

type TemplatePdfImageProps = {
  /** URL of the PDF (`/template/:id/preview?version=…`). */
  url: string
  alt: string
  /** CSS pixel width the page is rendered at (scaled by devicePixelRatio). */
  renderWidth: number
}

type State = 'loading' | 'ready' | 'missing'

export default function TemplatePdfImage({
  url,
  alt,
  renderWidth,
}: TemplatePdfImageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [state, setState] = useState<State>('loading')

  useEffect(() => {
    let cancelled = false
    let destroy: (() => unknown) | undefined
    setState('loading')
    ;(async () => {
      try {
        const { loadPdfDocumentFromUrl } = await import(
          /* webpackChunkName: "pdf-js" */ '@/features/pdf-preview/util/pdf-js'
        )
        if (cancelled) return
        const task = loadPdfDocumentFromUrl(url, { disableAutoFetch: false })
        destroy = () => task.destroy()
        const pdf = await task.promise
        const page = await pdf.getPage(1)
        const base = page.getViewport({ scale: 1 })
        const ratio = window.devicePixelRatio || 1
        const viewport = page.getViewport({
          scale: (renderWidth * ratio) / base.width,
        })
        const canvas = canvasRef.current
        if (cancelled || !canvas) return
        canvas.width = Math.floor(viewport.width)
        canvas.height = Math.floor(viewport.height)
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('no 2d context')
        await page.render({ canvasContext: ctx, viewport }).promise
        if (!cancelled) setState('ready')
      } catch (error) {
        // 404 = template published without a compiled PDF
        if (!cancelled) {
          debugConsole.warn('template preview unavailable', url, error)
          setState('missing')
        }
      }
    })()
    return () => {
      cancelled = true
      destroy?.()
    }
  }, [url, renderWidth])

  return (
    <>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={alt}
        style={{
          display: state === 'ready' ? 'block' : 'none',
          width: '100%',
          height: 'auto',
        }}
      />
      {state !== 'ready' && (
        <div
          className="cloudleaf-template-preview-placeholder"
          aria-label={alt}
          style={{
            aspectRatio: '1 / 1.414',
            width: '100%',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '0.5rem',
            background: 'var(--bg-light-secondary, #f4f5f6)',
            color: 'var(--content-secondary, #6b7280)',
            textAlign: 'center',
            padding: '1rem',
          }}
        >
          <span
            className="material-symbols material-symbols-rounded"
            aria-hidden="true"
            style={{ fontSize: '3rem' }}
          >
            {state === 'loading' ? 'hourglass_empty' : 'description'}
          </span>
          {state === 'missing' && (
            <span>
              {alt}
              <br />
              <small>No preview — compile and re-publish to add one</small>
            </span>
          )}
        </div>
      )}
    </>
  )
}
