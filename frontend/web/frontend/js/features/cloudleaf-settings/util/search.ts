/**
 * Settings search (pure; unit-tested in worker/test/settings/search.test.ts).
 * Every whitespace-separated term must match the setting's label, description, keywords or its
 * category title (case/diacritics-insensitive, prefix-of-word or substring).
 */
export interface SearchableSetting {
  id: string
  category: string
  label: string
  description?: string
  keywords?: string[]
}

export interface SearchableCategory {
  id: string
  title: string
  keywords?: string[]
}

export const normalize = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()

export function searchSettings<T extends SearchableSetting>(query: string, settings: T[], categories: SearchableCategory[]): T[] {
  const terms = normalize(query).split(/\s+/).filter(Boolean)
  if (!terms.length) return []
  const catText = new Map(categories.map(c => [c.id, normalize([c.title, ...(c.keywords ?? [])].join(' '))]))
  const scored: { s: T; score: number; i: number }[] = []
  settings.forEach((s, i) => {
    const label = normalize(s.label)
    const rest = normalize([s.description ?? '', ...(s.keywords ?? [])].join(' '))
    const cat = catText.get(s.category) ?? ''
    let score = 0
    for (const t of terms) {
      if (label.startsWith(t)) score += 4
      else if (new RegExp(`\\b${escapeRe(t)}`).test(label)) score += 3
      else if (label.includes(t)) score += 2
      else if (rest.includes(t)) score += 1
      else if (cat.includes(t)) score += 0.5
      else return
    }
    scored.push({ s, score, i })
  })
  return scored.sort((a, b) => b.score - a.score || a.i - b.i).map(x => x.s)
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** `#ai` → 'ai' when it names a category (aliases: legacy `#github-sync` → github). */
export function categoryFromHash(hash: string, ids: string[], fallback: string): string {
  const h = decodeURIComponent(hash.replace(/^#/, '')).toLowerCase()
  const aliases: Record<string, string> = { 'github-sync': 'github', backup: 'backups', shortcuts: 'keyboard', usage: 'usage', costs: 'usage' }
  const id = aliases[h] ?? h
  return ids.includes(id) ? id : fallback
}

export function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let u = 0
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024
    u++
  }
  return `${v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v)} ${units[u]}`
}

export const formatUsd = (n: number) => (n === 0 ? '$0.00' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`)
