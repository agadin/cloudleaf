/** git blob sha1: sha1("blob <byteLength>\0" + bytes). Matches history-v1 and GitHub blob SHAs. */
export async function gitBlobHash(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`)
  const buf = new Uint8Array(header.byteLength + bytes.byteLength)
  buf.set(header, 0)
  buf.set(bytes, header.byteLength)
  const digest = await crypto.subtle.digest('SHA-1', buf)
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}
/** Text of a doc as stored in history (lines joined by \n). */
export const docText = (lines: string[]) => lines.join('\n')
