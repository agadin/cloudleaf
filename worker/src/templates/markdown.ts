/**
 * Small CommonMark subset → safe HTML, standing in for upstream's `marked` + `sanitize-html`
 * (TemplateGalleryHelper.renderTemplateHtmlFields / CleanHtml.mjs). Input is HTML-escaped first,
 * so the output only ever contains the tags emitted here (the "reachText" / "linksOnly" sets).
 */

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

const SAFE_URL = /^(https?:\/\/|mailto:)/i

/** Inline markup on already-escaped text. `linksOnly` drops emphasis/code tags (keeps their text). */
function inline(escaped: string, linksOnly = false): string {
  const codes: string[] = []
  let s = escaped.replace(/`([^`]+)`/g, (_m, code: string) => {
    codes.push(linksOnly ? code : `<code>${code}</code>`)
    return `\u0000${codes.length - 1}\u0000`
  })
  // [text](url)
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text: string, url: string) => {
    const raw = url.replace(/&amp;/g, '&')
    return SAFE_URL.test(raw) ? `<a href="${url}">${text}</a>` : text
  })
  // <https://…> autolinks (escaped as &lt;…&gt;)
  s = s.replace(/&lt;((?:https?:\/\/|mailto:)[^\s&]+(?:&amp;[^\s&]+)*)&gt;/gi, (_m, url: string) => `<a href="${url}">${url}</a>`)
  if (!linksOnly) {
    s = s
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^_]+)__/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_([^_\s][^_]*)_(?=[^\w]|$)/g, '$1<em>$2</em>')
  } else {
    s = s.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1$2')
  }
  return s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codes[Number(i)])
}

/** Block-level rendering (paragraphs, headings, lists, quotes, fenced code, rules). */
export function markdownToHtml(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let i = 0
  const isBlank = (l: string) => /^\s*$/.test(l)
  while (i < lines.length) {
    const line = lines[i]
    if (isBlank(line)) {
      i++
      continue
    }
    if (/^\s*```/.test(line)) {
      const body: string[] = []
      i++
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++])
      i++
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`)
      continue
    }
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (h) {
      out.push(`<h${h[1].length}>${inline(esc(h[2]))}</h${h[1].length}>`)
      i++
      continue
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push('<hr>')
      i++
      continue
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''))
      out.push(`<blockquote>${markdownToHtml(body.join('\n'))}</blockquote>`)
      continue
    }
    const ul = /^\s*[-*+]\s+/
    const ol = /^\s*\d+[.)]\s+/
    if (ul.test(line) || ol.test(line)) {
      const re = ul.test(line) ? ul : ol
      const tag = re === ul ? 'ul' : 'ol'
      const items: string[] = []
      while (i < lines.length && !isBlank(lines[i])) {
        if (re.test(lines[i])) items.push(lines[i].replace(re, ''))
        else if (items.length) items[items.length - 1] += ' ' + lines[i].trim()
        i++
      }
      out.push(`<${tag}>${items.map(it => `<li>${inline(esc(it))}</li>`).join('')}</${tag}>`)
      continue
    }
    const para: string[] = []
    while (i < lines.length && !isBlank(lines[i]) && !/^(#{1,6}\s|\s*```|\s*>)/.test(lines[i])) para.push(lines[i++].trim())
    out.push(`<p>${inline(esc(para.join('\n')))}</p>`)
  }
  return out.join('\n')
}

/** Author field ("linksOnly"): text with links, no other markup. */
export function markdownToLinksOnly(md: string): string {
  return inline(esc(md.replace(/\r\n?/g, '\n').trim()), true).replace(/\n+/g, ' ')
}

/** Tags stripped ("plainText"); entities kept as-is (the list view renders it as HTML). */
export function htmlToPlainText(html: string): string {
  return html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
}
