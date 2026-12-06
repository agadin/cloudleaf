/** HMAC-SHA256 signed, expiring URLs for internal callers (e.g. the compile container fetching blobs). */
async function key(secret: string) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('')
export async function signPath(secret: string, path: string, ttlSeconds = 600): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds
  const sig = hex(await crypto.subtle.sign('HMAC', await key(secret), new TextEncoder().encode(`${path}|${exp}`)))
  return `${path}?exp=${exp}&sig=${sig}`
}
export async function verifyPath(secret: string, path: string, exp: string | null, sig: string | null): Promise<boolean> {
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false
  const expected = hex(await crypto.subtle.sign('HMAC', await key(secret), new TextEncoder().encode(`${path}|${exp}`)))
  const a = new TextEncoder().encode(expected), b = new TextEncoder().encode(sig)
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b)
}
