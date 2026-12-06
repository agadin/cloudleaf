// Pure helpers of the /settings frontend (frontend/web/frontend/js/features/cloudleaf-settings/util/search.ts).
import { describe, expect, it } from 'vitest'
import { categoryFromHash, formatBytes, formatUsd, searchSettings } from '../../../frontend/web/frontend/js/features/cloudleaf-settings/util/search'

const categories = [
  { id: 'appearance', title: 'Appearance', keywords: ['look'] },
  { id: 'editor', title: 'Editor' },
  { id: 'compiler', title: 'Compiler' },
  { id: 'backups', title: 'Backups' },
]
const settings = [
  { id: 'overallTheme', category: 'appearance', label: 'Theme', description: 'Light, dark or system', keywords: ['dark mode'] },
  { id: 'editorTheme', category: 'appearance', label: 'Editor theme', description: 'Code editor colour scheme' },
  { id: 'mode', category: 'editor', label: 'Keybindings', description: 'Vim or Emacs emulation', keywords: ['vim', 'emacs'] },
  { id: 'compileTimeoutS', category: 'compiler', label: 'Compile timeout', description: 'Stop long compiles' },
  { id: 'containerIdleMs', category: 'compiler', label: 'Keep compiler awake', description: 'Container idle timeout' },
  { id: 'backups', category: 'backups', label: 'Encrypted backups', keywords: ['restore'] },
]

describe('searchSettings', () => {
  it('matches labels, descriptions, keywords and category titles; label prefix ranks first', () => {
    expect(searchSettings('theme', settings, categories).map(s => s.id)).toEqual(['overallTheme', 'editorTheme'])
    expect(searchSettings('vim', settings, categories).map(s => s.id)).toEqual(['mode'])
    expect(searchSettings('timeout', settings, categories).map(s => s.id)).toEqual(['compileTimeoutS', 'containerIdleMs'])
    expect(searchSettings('RESTORE', settings, categories).map(s => s.id)).toEqual(['backups'])
    expect(searchSettings('look', settings, categories).map(s => s.id)).toEqual(['overallTheme', 'editorTheme'])
  })

  it('requires every term to match and ignores diacritics and blank queries', () => {
    expect(searchSettings('dark editor', settings, categories).map(s => s.id)).toEqual([])
    expect(searchSettings('compile idle', settings, categories).map(s => s.id)).toEqual(['containerIdleMs'])
    expect(searchSettings('thème', settings, categories).map(s => s.id)).toEqual(['overallTheme', 'editorTheme'])
    expect(searchSettings('   ', settings, categories)).toEqual([])
    expect(searchSettings('(', settings, categories)).toEqual([])
  })
})

describe('categoryFromHash', () => {
  const ids = ['account', 'ai', 'github', 'backups', 'keyboard']
  it('maps hashes and legacy aliases to categories', () => {
    expect(categoryFromHash('#ai', ids, 'account')).toBe('ai')
    expect(categoryFromHash('#AI', ids, 'account')).toBe('ai')
    expect(categoryFromHash('#github-sync', ids, 'account')).toBe('github')
    expect(categoryFromHash('#shortcuts', ids, 'account')).toBe('keyboard')
    expect(categoryFromHash('', ids, 'account')).toBe('account')
    expect(categoryFromHash('#nope', ids, 'account')).toBe('account')
  })
})

describe('formatting', () => {
  it('formats bytes and dollars', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1536)).toBe('1.50 KB')
    expect(formatBytes(50 * 1024 * 1024)).toBe('50.0 MB')
    expect(formatBytes(null)).toBe('—')
    expect(formatUsd(0)).toBe('$0.00')
    expect(formatUsd(0.0012)).toBe('$0.0012')
    expect(formatUsd(1.234)).toBe('$1.23')
  })
})
