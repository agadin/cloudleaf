import { describe, expect, it } from 'vitest'
import { setManifestForTesting } from '../../src/pages'
import { setup } from './helpers'

const TID = 'aaaaaaaaaaaaaaaaaaaaaaaa'

describe('chat + review threads', () => {
  it('global chat: post emits new-chat-message with clientId, list newest first, edit/delete emit', async () => {
    const s = setup()
    const { project_id: id } = await s.json('POST', '/project/new', { projectName: 'C' })
    const u = await s.json('GET', '/user/personal_info')
    s.dos.reset()
    expect((await s.req('POST', `/project/${id}/messages`, { content: 'one', client_id: 'c1' })).status).toBe(204)
    await new Promise(r => setTimeout(r, 2))
    await s.req('POST', `/project/${id}/messages`, { content: 'two', client_id: 'c2' })
    const [ev] = s.dos.emits(id)
    expect(ev).toEqual(['new-chat-message', { id: expect.any(String), content: 'one', timestamp: expect.any(Number), user_id: u.id, user: u, clientId: 'c1' }])
    const msgs = await s.json('GET', `/project/${id}/messages?limit=50`)
    expect(msgs.map((m: any) => m.content)).toEqual(['two', 'one'])
    expect(msgs[0].user).toEqual(u)
    s.dos.reset()
    await s.req('POST', `/project/${id}/messages/${msgs[0].id}/edit`, { content: 'deux' })
    await s.req('DELETE', `/project/${id}/messages/${msgs[1].id}`)
    expect(s.dos.emits(id)).toEqual([
      ['edit-global-message', { messageId: msgs[0].id, userId: u.id, content: 'deux' }],
      ['delete-global-message', { messageId: msgs[1].id, userId: u.id }],
    ])
  })

  it('threads: comment, resolve, reopen, edit, delete; ProjectDO called for deleteComment / acceptChanges', async () => {
    const s = setup()
    const { project_id: id } = await s.json('POST', '/project/new', { projectName: 'R' })
    const u = await s.json('GET', '/user/personal_info')
    const docId = 'b'.repeat(24)
    s.dos.reset()
    await s.req('POST', `/project/${id}/thread/${TID}/messages`, { content: 'look here' })
    let threads = await s.json('GET', `/project/${id}/threads`)
    const msg = threads[TID].messages[0]
    expect(msg).toMatchObject({ content: 'look here', user_id: u.id, user: u })
    await s.req('POST', `/project/${id}/doc/${docId}/thread/${TID}/resolve`)
    threads = await s.json('GET', `/project/${id}/threads`)
    expect(threads[TID]).toMatchObject({ resolved: true, resolved_by_user_id: u.id, resolved_by_user: u, resolved_at: expect.any(String) })
    await s.req('POST', `/project/${id}/doc/${docId}/thread/${TID}/reopen`)
    expect((await s.json('GET', `/project/${id}/threads`))[TID].resolved).toBeUndefined()
    await s.req('POST', `/project/${id}/thread/${TID}/messages/${msg.id}/edit`, { content: 'edited' })
    await s.req('POST', `/project/${id}/doc/${docId}/changes/accept`, { change_ids: ['c1'] })
    await s.req('POST', `/project/${id}/track_changes`, { on_for: { [u.id]: true }, on_for_guests: true })
    await s.req('DELETE', `/project/${id}/doc/${docId}/thread/${TID}`)
    expect(s.dos.emits(id)).toEqual([
      ['new-comment', TID, { id: msg.id, content: 'look here', timestamp: msg.timestamp, user_id: u.id, user: u }],
      ['resolve-thread', TID, u],
      ['reopen-thread', TID],
      ['edit-message', TID, msg.id, 'edited'],
      ['accept-changes', docId, ['c1']],
      ['toggle-track-changes', { [u.id]: true, __guests__: true }],
      ['delete-thread', TID],
    ])
    expect(s.dos.calls.filter(c => c.method === 'acceptChanges').map(c => c.args)).toEqual([[docId, ['c1']]])
    expect(s.dos.calls.filter(c => c.method === 'deleteComment').map(c => c.args)).toEqual([[docId, TID, u.id]])
    expect(await s.json('GET', `/project/${id}/threads`)).toEqual({})
  })
})

describe('pages + stubs', () => {
  it('serves dashboard/editor/settings HTML and P2 stubs', async () => {
    const s = setup()
    // fake webpack manifest: every entrypoint resolves to one js + one css file
    const entrypoints = new Proxy({}, { get: (_t, name) => ({ assets: { js: [`/js/${String(name)}.js`], css: [`/stylesheets/${String(name)}.css`] } }) })
    setManifestForTesting({ entrypoints } as any)
    const { project_id: id } = await s.json('POST', '/project/new', { projectName: 'Pg' })
    for (const path of ['/project', '/project/trashed', `/project/${id}`, `/Project/${id}/detacher`, '/settings']) {
      const r = await s.req('GET', path)
      expect(r.status, path).toBe(200)
      expect(r.headers.get('content-type')).toContain('text/html')
      expect(await r.text()).toContain(await s.token())
    }
    // the account settings page moved to /settings (Cloudleaf settings view)
    const old = await s.req('GET', '/user/settings')
    expect(old.status).toBe(302)
    expect(old.headers.get('location')).toBe('/settings')
    expect((await s.req('GET', `/project/${'0'.repeat(24)}`)).status).toBe(404)
    expect(await s.json('GET', '/system/messages')).toEqual([])
    expect((await s.req('PUT', `/editingSession/${id}`, {})).status).toBe(204)
    expect((await s.req('POST', '/error/client', {})).status).toBe(204)
    const meta = await s.json('GET', `/project/${id}/metadata`)
    const [m] = Object.values(meta.projectMeta) as any[]
    expect(m).toMatchObject({ documentClass: 'article', packageNames: ['graphicx'] })
  })
})
