/**
 * /settings — Claude-style settings view: search + categories on the left, the selected category
 * (or the search results across all categories) on the right. URL hash = category (`/settings#ai`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import classNames from 'classnames'
import withErrorBoundary from '@/infrastructure/error-boundary'
import { GenericErrorBoundaryFallback } from '@/shared/components/generic-error-boundary-fallback'
import useWaitForI18n from '@/shared/hooks/use-wait-for-i18n'
import useThemedPage from '@/shared/hooks/use-themed-page'
import { SplitTestProvider } from '@/shared/context/split-test-context'
import { UserSettingsProvider } from '@/shared/context/user-settings-context'
import MaterialIcon from '@/shared/components/material-icon'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import { CloudleafSettingsProvider, useCloudleafSettings } from '../context/settings-context'
import { CATEGORIES, SETTINGS, type SettingDef } from '../registry'
import { categoryFromHash, searchSettings } from '../util/search'
import '../cloudleaf-settings.scss'

const CATEGORY_IDS = CATEGORIES.map(c => c.id)
/** Rendered inside the dashboard's settings overlay (iframe `/settings?embed=1`). */
const EMBEDDED = new URLSearchParams(window.location.search).has('embed') && window.parent !== window
function notifyParent(type: 'cl-settings-close' | 'cl-settings-saved') {
  if (EMBEDDED) window.parent.postMessage({ type }, window.location.origin)
}
const DEFAULT_CATEGORY = 'account'

function SettingItem({ def, highlighted }: { def: SettingDef; highlighted: boolean }) {
  return (
    <div id={`cl-s-${def.id}`} className={classNames('cl-setting-item', { 'cl-setting-item-flash': highlighted })} data-setting-id={def.id}>
      {def.render()}
    </div>
  )
}

function SaveIndicator() {
  const { saveState } = useCloudleafSettings()
  useEffect(() => {
    if (saveState.state === 'saved') notifyParent('cl-settings-saved')
  }, [saveState.state])
  if (saveState.state === 'idle') return null
  return (
    <div className={classNames('cl-save-indicator', `cl-save-${saveState.state}`)} role="status" aria-live="polite">
      {saveState.state === 'saving' && 'Saving…'}
      {saveState.state === 'saved' && (
        <>
          <MaterialIcon type="check" /> Saved
        </>
      )}
      {saveState.state === 'error' && (
        <>
          <MaterialIcon type="error" /> {saveState.message ?? 'Could not save'}
        </>
      )}
    </div>
  )
}

function SettingsPage() {
  useThemedPage()
  const [category, setCategory] = useState(() => categoryFromHash(window.location.hash, CATEGORY_IDS, DEFAULT_CATEGORY))
  const [query, setQuery] = useState('')
  const [flash, setFlash] = useState<string | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onHash = () => {
      setCategory(categoryFromHash(window.location.hash, CATEGORY_IDS, DEFAULT_CATEGORY))
      setQuery('')
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  // "/" focuses the search, Esc clears it
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
      if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        searchRef.current?.focus()
      } else if (e.key === 'Escape' && t === searchRef.current && query) {
        setQuery('')
      } else if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('.modal.show')) {
        notifyParent('cl-settings-close')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [query])

  const results = useMemo(() => searchSettings(query, SETTINGS, CATEGORIES), [query])
  const searching = query.trim().length > 0
  const countByCategory = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of results) m.set(r.category, (m.get(r.category) ?? 0) + 1)
    return m
  }, [results])

  // scroll target applied after the category has rendered
  const [pending, setPending] = useState<{ id: string | null } | null>(null)
  useEffect(() => {
    if (!pending) return
    const settingId = pending.id
    setPending(null)
    if (settingId) {
      document.getElementById(`cl-s-${settingId}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      setFlash(settingId)
      window.setTimeout(() => setFlash(f => (f === settingId ? null : f)), 1600)
      return
    }
    window.scrollTo({ top: 0 })
  }, [pending])

  const goTo = useCallback((cat: string, settingId?: string) => {
    if (window.location.hash !== `#${cat}`) window.history.pushState(null, '', `#${cat}`)
    setCategory(cat)
    setQuery('')
    setPending({ id: settingId ?? null })
  }, [])

  const current = CATEGORIES.find(c => c.id === category) ?? CATEGORIES[0]
  const settingsHere = SETTINGS.filter(s => s.category === current.id)

  return (
    <div className={classNames('cl-settings', { 'cl-settings-embedded': EMBEDDED })}>
      <header className="cl-settings-topbar">
        {EMBEDDED ? (
          <span className="cl-settings-overlay-title">Settings</span>
        ) : (
          <a href="/project" className="cl-settings-brand" aria-label="Back to projects">
            <MaterialIcon type="arrow_back" className="cl-settings-back-icon" />
            <img src="/img/cloudleaf/logo.svg" alt="Cloudleaf" className="cl-logo cl-logo-light" height={28} />
            <img src="/img/cloudleaf/logo-dark.svg" alt="Cloudleaf" className="cl-logo cl-logo-dark" height={28} />
          </a>
        )}
        <div className="cl-settings-topbar-right">
          <SaveIndicator />
          {EMBEDDED && (
            <button type="button" className="cl-settings-close" aria-label="Close settings" onClick={() => notifyParent('cl-settings-close')}>
              <MaterialIcon type="close" />
            </button>
          )}
        </div>
      </header>
      <div className="cl-settings-layout">
        <nav className="cl-settings-sidebar" aria-label="Settings categories">
          {!EMBEDDED && <h1 className="cl-settings-title">Settings</h1>}
          <div className="cl-settings-search">
            <OLFormControl
              ref={searchRef}
              type="search"
              placeholder="Search settings"
              aria-label="Search settings"
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && results[0]) goTo(results[0].category, results[0].id)
              }}
              prepend={<MaterialIcon type="search" />}
            />
          </div>
          <ul className="cl-settings-categories list-unstyled" role="list">
            {CATEGORIES.map(c => {
              const n = countByCategory.get(c.id) ?? 0
              const first = results.find(r => r.category === c.id)
              return (
                <li key={c.id}>
                  <a
                    href={`#${c.id}`}
                    className={classNames('cl-settings-category', {
                      active: !searching && c.id === current.id,
                      'cl-dim': searching && n === 0,
                    })}
                    aria-current={!searching && c.id === current.id ? 'page' : undefined}
                    onClick={e => {
                      e.preventDefault()
                      goTo(c.id, searching ? first?.id : undefined)
                    }}
                  >
                    <MaterialIcon type={c.icon} className="cl-settings-category-icon" />
                    <span className="cl-settings-category-title">{c.title}</span>
                    {searching && n > 0 && <span className="cl-settings-count">{n}</span>}
                  </a>
                </li>
              )
            })}
          </ul>
        </nav>

        <main className="cl-settings-content" id="main-content">
          {searching ? (
            <section aria-label="Search results">
              <h2 className="cl-settings-section-title">
                {results.length === 0 ? 'No settings found' : `${results.length} ${results.length === 1 ? 'result' : 'results'}`}
                <span className="cl-settings-query"> for “{query.trim()}”</span>
              </h2>
              {results.length === 0 && <p className="cl-settings-section-description">Try another word, e.g. “dark”, “vim”, “timeout” or “backup”.</p>}
              {CATEGORIES.filter(c => countByCategory.has(c.id)).map(c => (
                <div key={c.id} className="cl-settings-result-group">
                  <div className="cl-settings-result-heading">
                    <MaterialIcon type={c.icon} />
                    <span>{c.title}</span>
                    <a
                      href={`#${c.id}`}
                      className="cl-settings-result-open"
                      onClick={e => {
                        e.preventDefault()
                        goTo(c.id, results.find(r => r.category === c.id)?.id)
                      }}
                    >
                      Open {c.title}
                    </a>
                  </div>
                  <div className="cl-settings-card">
                    {results
                      .filter(r => r.category === c.id)
                      .map(def => (
                        <SettingItem key={def.id} def={def} highlighted={false} />
                      ))}
                  </div>
                </div>
              ))}
            </section>
          ) : (
            <section aria-labelledby="cl-settings-category-title">
              <h2 className="cl-settings-section-title" id="cl-settings-category-title">
                {current.title}
              </h2>
              <p className="cl-settings-section-description">{current.description}</p>
              <div className="cl-settings-card">
                {settingsHere.map(def => (
                  <SettingItem key={def.id} def={def} highlighted={flash === def.id} />
                ))}
              </div>
            </section>
          )}
        </main>
      </div>
    </div>
  )
}

function CloudleafSettingsRoot() {
  const { isReady } = useWaitForI18n()
  if (!isReady) return null
  return (
    <SplitTestProvider>
      <UserSettingsProvider>
        <CloudleafSettingsProvider>
          <SettingsPage />
        </CloudleafSettingsProvider>
      </UserSettingsProvider>
    </SplitTestProvider>
  )
}

export default withErrorBoundary(CloudleafSettingsRoot, () => <GenericErrorBoundaryFallback />)
