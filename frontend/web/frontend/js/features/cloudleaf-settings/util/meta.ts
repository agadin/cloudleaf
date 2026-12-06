/** Reads a server-rendered `ol-*` JSON meta tag that is not part of Overleaf's typed Meta map. */
export function readJsonMeta<T>(name: string): T | undefined {
  try {
    const el = document.head.querySelector(`meta[name="${name}"]`) as HTMLMetaElement | null
    const raw = el?.content
    return raw ? (JSON.parse(raw) as T) : undefined
  } catch {
    return undefined
  }
}
