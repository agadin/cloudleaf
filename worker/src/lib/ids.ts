/** 24-hex Mongo-style ObjectId: 4-byte big-endian seconds + 8 random bytes. */
export function newObjectId(date = new Date()): string {
  const ts = Math.floor(date.getTime() / 1000).toString(16).padStart(8, '0')
  const rnd = crypto.getRandomValues(new Uint8Array(8))
  return ts + [...rnd].map(b => b.toString(16).padStart(2, '0')).join('')
}
export const isObjectId = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{24}$/.test(s)
export const objectIdDate = (id: string) => new Date(parseInt(id.slice(0, 8), 16) * 1000)
