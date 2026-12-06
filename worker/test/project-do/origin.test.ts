// Cross-site WebSocket hijacking guard on the socket.io upgrade route.
import { env, SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { newObjectId } from '../../src/lib/ids'
import { allowedWsOrigins, wsOriginAllowed } from '../../src/project-do/routes'
import { makeUser } from './helpers'

async function upgrade(origin: string | undefined, host = 'http://cloudleaf.test') {
  const projectId = newObjectId()
  const stub = env.PROJECT_DO.getByName(projectId)
  await stub.init(projectId)
  const headers: Record<string, string> = { Upgrade: 'websocket', 'x-test-user': JSON.stringify(makeUser('A')) }
  if (origin !== undefined) headers.Origin = origin
  const res = await SELF.fetch(`${host}/socket.io/1/websocket/abc?projectId=${projectId}`, { headers })
  if (res.webSocket) {
    res.webSocket.accept()
    res.webSocket.close()
  }
  return res
}

describe('websocket upgrade Origin check', () => {
  it('rejects a cross-origin upgrade with 403 before reaching the DO', async () => {
    for (const o of ['https://evil.example', 'http://cloudleaf.test.evil.example', 'https://cloudleaf.test', 'http://cloudleaf.test:8080', 'null', 'tauri://localhost']) {
      const res = await upgrade(o)
      expect(res.status, o).toBe(403)
      expect(res.webSocket, o).toBeNull()
    }
  })

  it('allows a same-origin upgrade', async () => {
    const res = await upgrade('http://cloudleaf.test')
    expect(res.status).toBe(101)
    expect(res.webSocket).not.toBeNull()
  })

  it('allows the desktop loopback origin when it matches the request host', async () => {
    const res = await upgrade('http://127.0.0.1:8797', 'http://127.0.0.1:8797')
    expect(res.status).toBe(101)
  })

  it('allows an upgrade with no Origin header (non-browser client)', async () => {
    const res = await upgrade(undefined)
    expect(res.status).toBe(101)
    expect(res.webSocket).not.toBeNull()
  })
})

describe('wsOriginAllowed', () => {
  const deployed = 'https://cloudleaf.example.com'
  it('accepts APP_ORIGIN even if the request URL host differs', () => {
    expect(wsOriginAllowed(deployed, 'http://internal/socket.io/1/websocket/x', deployed)).toBe(true)
    expect(wsOriginAllowed('https://evil.example', 'http://internal/socket.io/1/websocket/x', deployed)).toBe(false)
  })
  it('treats 127.0.0.1 and localhost as twins for a loopback APP_ORIGIN only', () => {
    const local = 'http://127.0.0.1:8797'
    expect(allowedWsOrigins('http://127.0.0.1:8797/socket.io', local)).toEqual(new Set([local, 'http://localhost:8797']))
    expect(wsOriginAllowed('http://localhost:8797', 'http://127.0.0.1:8797/x', local)).toBe(true)
    expect(wsOriginAllowed('http://localhost:8800', 'http://127.0.0.1:8797/x', local)).toBe(false)
    expect(allowedWsOrigins(`${deployed}/x`, deployed)).toEqual(new Set([deployed]))
  })
  it('rejects malformed and opaque origins', () => {
    for (const o of ['', 'null', 'not a url', 'file://', 'chrome-extension://abc']) {
      expect(wsOriginAllowed(o, 'http://cloudleaf.test/x', undefined), o).toBe(false)
    }
  })
})
