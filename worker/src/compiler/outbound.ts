/**
 * Outbound gateway for the compile container. CompilerDO registers it with
 * `ctx.container.interceptOutboundHttp(BLOB_HOST, ctx.exports.CompilerBlobGateway)` so clsi can
 * download binary resources from R2 without internet access and without passing Cloudflare Access.
 * Must be exported from the Worker main module (worker/src/index.ts) to appear in ctx.exports.
 */
import { WorkerEntrypoint } from 'cloudflare:workers'
import { R2Keys, type Env } from '../contracts'
import { verifyPath } from '../lib/sign'

export async function serveSignedBlob(env: Pick<Env, 'BLOBS' | 'SIGNING_KEY'>, request: Request): Promise<Response> {
  const url = new URL(request.url)
  const m = url.pathname.match(/^\/internal\/blob\/([0-9a-f]{40})$/)
  if (!m || request.method !== 'GET') return new Response('not found', { status: 404 })
  const ok = await verifyPath(env.SIGNING_KEY, url.pathname, url.searchParams.get('exp'), url.searchParams.get('sig'))
  if (!ok) return new Response('forbidden', { status: 403 })
  const obj = await env.BLOBS.get(R2Keys.blob(m[1]))
  if (!obj) return new Response('not found', { status: 404 })
  return new Response(obj.body, {
    headers: { 'content-type': 'application/octet-stream', 'content-length': String(obj.size), etag: m[1] },
  })
}

export class CompilerBlobGateway extends WorkerEntrypoint<Env> {
  fetch(request: Request): Promise<Response> {
    return serveSignedBlob(this.env, request)
  }
}
