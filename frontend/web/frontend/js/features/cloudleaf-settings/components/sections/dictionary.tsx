/** Dictionary management: the words you added with "Add to dictionary" (GET /spelling/dict). */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { getJSON, postJSON } from '@/infrastructure/fetch-json'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import Notification from '@/shared/components/notification'
import { BlockRow } from '../controls'

export function DictionarySetting() {
  const [words, setWords] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [newWord, setNewWord] = useState('')

  useEffect(() => {
    getJSON<string[]>('/spelling/dict')
      .then(setWords)
      .catch(() => setError('Could not load your dictionary.'))
  }, [])

  const remove = useCallback((word: string) => {
    postJSON('/spelling/unlearn', { body: { word } })
      .then(() => setWords(ws => (ws ?? []).filter(w => w !== word)))
      .catch(() => setError(`Could not remove “${word}”.`))
  }, [])

  const add = useCallback(() => {
    const word = newWord.trim()
    if (!word || /\s/.test(word)) return
    postJSON('/spelling/learn', { body: { word } })
      .then(() => {
        setWords(ws => [...new Set([...(ws ?? []), word])].sort((a, b) => a.localeCompare(b)))
        setNewWord('')
      })
      .catch(() => setError(`Could not add “${word}”.`))
  }, [newWord])

  const shown = useMemo(() => (words ?? []).filter(w => w.toLowerCase().includes(filter.toLowerCase())), [words, filter])

  return (
    <BlockRow id="dictionary" label="Dictionary" description="Words the spell checker accepts in every project. Changes apply the next time a project is opened.">
      {error && <Notification type="error" content={error} />}
      <div className="cl-dictionary-toolbar">
        <OLFormControl size="sm" placeholder="Filter words" aria-label="Filter dictionary words" value={filter} onChange={e => setFilter(e.target.value)} />
        <form
          className="cl-dictionary-add"
          onSubmit={e => {
            e.preventDefault()
            add()
          }}
        >
          <OLFormControl size="sm" placeholder="Add a word" aria-label="Add a word to the dictionary" value={newWord} maxLength={100} onChange={e => setNewWord(e.target.value)} />
          <OLButton type="submit" size="sm" variant="secondary" disabled={!newWord.trim() || /\s/.test(newWord.trim())}>
            Add
          </OLButton>
        </form>
      </div>
      {words === null && !error ? (
        <div className="text-muted small">Loading…</div>
      ) : shown.length === 0 ? (
        <div className="text-muted small">{words?.length ? 'No words match the filter.' : 'Your dictionary is empty.'}</div>
      ) : (
        <ul className="cl-dictionary-list list-unstyled">
          {shown.map(w => (
            <li key={w}>
              <span translate="no">{w}</span>
              <OLIconButton size="sm" variant="ghost" icon="delete" accessibilityLabel={`Remove ${w}`} onClick={() => remove(w)} />
            </li>
          ))}
        </ul>
      )}
    </BlockRow>
  )
}
