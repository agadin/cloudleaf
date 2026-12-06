// Cloudleaf dashboard master search: project names, file paths and doc contents across all projects
// (GET /api/cloudleaf/search, worker/src/api/routes/search.ts). Typing also filters the project table
// by name. ⌘K / Ctrl+K focuses it; ↑/↓ + Enter navigate; Esc closes.
import {
  Fragment,
  KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import classNames from 'classnames'
import {
  File as FileIcon,
  FileText,
  Folder,
  MagnifyingGlass,
  TextAlignLeft,
  X,
} from '@phosphor-icons/react'
import { getJSON } from '@/infrastructure/fetch-json'
import { useProjectListContext } from '../../context/project-list-context'

type Range = [number, number]
type SearchResponse = {
  query: string
  projects: Array<{
    id: string
    name: string
    lastUpdated: string
    archived: boolean
    trashed: boolean
  }>
  files: Array<{
    projectId: string
    projectName: string
    id: string
    type: 'doc' | 'file'
    path: string
  }>
  content: Array<{
    projectId: string
    projectName: string
    docId: string
    path: string
    total: number
    matches: Array<{ line: number; text: string; ranges: Range[] }>
  }>
  indexing: number
}

type Item = { key: string; href: string; group: string; node: JSX.Element }

const isMac =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

/** Editor URL for a hit: Overleaf's `?doc=` deep link + `#cl-line=` (cloudleaf deep-link module). */
export function hitUrl(projectId: string, docId?: string, line?: number) {
  let url = `/project/${projectId}`
  if (docId) url += `?doc=${docId}`
  if (line) url += `#cl-line=${line}`
  return url
}

function Highlighted({ text, ranges }: { text: string; ranges: Range[] }) {
  const parts: JSX.Element[] = []
  let at = 0
  ranges.forEach(([s, e], i) => {
    if (s > at) parts.push(<Fragment key={`t${i}`}>{text.slice(at, s)}</Fragment>)
    parts.push(<mark key={`m${i}`}>{text.slice(s, e)}</mark>)
    at = e
  })
  if (at < text.length) parts.push(<Fragment key="end">{text.slice(at)}</Fragment>)
  return <>{parts}</>
}

function highlightName(name: string, q: string) {
  const i = name.toLowerCase().indexOf(q.toLowerCase())
  if (i < 0 || !q) return <>{name}</>
  return <Highlighted text={name} ranges={[[i, i + q.length]]} />
}

export default function MasterSearch() {
  const { searchText, setSearchText } = useProjectListContext()
  const [value, setValue] = useState(searchText)
  const [results, setResults] = useState<SearchResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const reqId = useRef(0)

  // ⌘K / Ctrl+K
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
        if (inputRef.current?.value) setOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // close on outside click
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!wrapperRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [])

  // debounced fetch
  useEffect(() => {
    const q = value.trim()
    setSearchText(q)
    if (!q) {
      setResults(null)
      setLoading(false)
      return
    }
    setLoading(true)
    const id = ++reqId.current
    const t = window.setTimeout(() => {
      getJSON<SearchResponse>(
        `/api/cloudleaf/search?q=${encodeURIComponent(q)}`
      )
        .then(r => {
          if (id === reqId.current) {
            setResults(r)
            setActive(0)
          }
        })
        .catch(() => {
          if (id === reqId.current) setResults(null)
        })
        .finally(() => {
          if (id === reqId.current) setLoading(false)
        })
    }, 220)
    return () => window.clearTimeout(t)
  }, [value, setSearchText])

  const q = value.trim()
  const items: Item[] = useMemo(() => {
    if (!results) return []
    const out: Item[] = []
    for (const p of results.projects) {
      out.push({
        key: `p-${p.id}`,
        href: hitUrl(p.id),
        group: 'Projects',
        node: (
          <>
            <Folder size={16} weight="duotone" className="cl-search-icon" />
            <span className="cl-search-main">{highlightName(p.name, q)}</span>
            {(p.archived || p.trashed) && (
              <span className="cl-search-badge">
                {p.trashed ? 'Trash' : 'Archived'}
              </span>
            )}
          </>
        ),
      })
    }
    for (const f of results.files) {
      out.push({
        key: `f-${f.projectId}-${f.id}`,
        href:
          f.type === 'doc'
            ? hitUrl(f.projectId, f.id)
            : hitUrl(f.projectId),
        group: 'Files',
        node: (
          <>
            {f.type === 'doc' ? (
              <FileText size={16} className="cl-search-icon" />
            ) : (
              <FileIcon size={16} className="cl-search-icon" />
            )}
            <span className="cl-search-main">
              {highlightName(f.path, q.includes('/') ? '' : q)}
            </span>
            <span className="cl-search-sub">{f.projectName}</span>
          </>
        ),
      })
    }
    for (const d of results.content) {
      d.matches.forEach((m, i) => {
        out.push({
          key: `c-${d.docId}-${m.line}`,
          href: hitUrl(d.projectId, d.docId, m.line),
          group: 'Content',
          node: (
            <>
              {i === 0 ? (
                <TextAlignLeft size={16} className="cl-search-icon" />
              ) : (
                <span className="cl-search-icon" />
              )}
              <span className="cl-search-line">{m.line}</span>
              <span className="cl-search-main cl-search-snippet">
                <Highlighted text={m.text} ranges={m.ranges} />
              </span>
              {i === 0 && (
                <span className="cl-search-sub">
                  {d.projectName} · {d.path}
                  {d.total > d.matches.length
                    ? ` · ${d.total} matches`
                    : ''}
                </span>
              )}
            </>
          ),
        })
      })
    }
    return out
  }, [results, q])

  const go = useCallback((href: string, newTab = false) => {
    if (newTab) window.open(href, '_blank', 'noopener')
    else window.location.assign(href)
  }, [])

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      if (open) setOpen(false)
      else setValue('')
      return
    }
    if (!items.length) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setOpen(true)
      setActive(a => (a + 1) % items.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive(a => (a - 1 + items.length) % items.length)
    } else if (e.key === 'Enter' && open) {
      e.preventDefault()
      go(items[active].href, e.metaKey || e.ctrlKey)
    }
  }

  useEffect(() => {
    document
      .getElementById(`cl-search-item-${active}`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const showPanel = open && q.length > 0
  let lastGroup = ''

  return (
    <div className="cl-master-search" ref={wrapperRef}>
      <div className="cl-master-search-box">
        <MagnifyingGlass size={18} className="cl-master-search-glass" />
        <input
          ref={inputRef}
          type="search"
          className="cl-master-search-input"
          placeholder="Search projects, files and text…"
          aria-label="Search all projects, files and document contents"
          role="combobox"
          aria-expanded={showPanel}
          aria-controls="cl-master-search-results"
          aria-activedescendant={
            showPanel && items.length ? `cl-search-item-${active}` : undefined
          }
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={e => {
            setValue(e.target.value)
            setOpen(true)
          }}
          onFocus={() => value && setOpen(true)}
          onKeyDown={onKeyDown}
        />
        {value ? (
          <button
            type="button"
            className="cl-master-search-clear"
            aria-label="Clear search"
            onClick={() => {
              setValue('')
              inputRef.current?.focus()
            }}
          >
            <X size={14} />
          </button>
        ) : (
          <kbd className="cl-master-search-kbd" aria-hidden="true">
            {isMac ? '⌘' : 'Ctrl'} K
          </kbd>
        )}
      </div>
      {showPanel && (
        <div
          className="cl-master-search-panel"
          id="cl-master-search-results"
          role="listbox"
          aria-label="Search results"
        >
          {loading && !results && (
            <div className="cl-search-empty">Searching…</div>
          )}
          {results && items.length === 0 && !loading && (
            <div className="cl-search-empty">
              No matches for “{q}”
              {q.length < 3 && (
                <div className="cl-search-hint">
                  Type at least 3 characters to search inside documents.
                </div>
              )}
            </div>
          )}
          {items.map((item, i) => {
            const header = item.group !== lastGroup
            lastGroup = item.group
            return (
              <Fragment key={item.key}>
                {header && (
                  <div className="cl-search-group" role="presentation">
                    {item.group}
                  </div>
                )}
                <a
                  id={`cl-search-item-${i}`}
                  role="option"
                  aria-selected={i === active}
                  href={item.href}
                  className={classNames('cl-search-item', {
                    active: i === active,
                  })}
                  onMouseEnter={() => setActive(i)}
                >
                  {item.node}
                </a>
              </Fragment>
            )
          })}
          {results && results.indexing > 0 && (
            <div className="cl-search-hint cl-search-footer">
              Indexing {results.indexing} more project
              {results.indexing === 1 ? '' : 's'}… results may be incomplete.
            </div>
          )}
        </div>
      )}
    </div>
  )
}
