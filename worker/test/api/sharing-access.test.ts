/**
 * Project sharing in Cloudflare Access mode (DEV_USER_EMAIL stands in for the Access identity; a second
 * user is a second DEV_USER_EMAIL). The invite page needs no extra login (Access already authenticated the
 * visitor), accepting works for any Access-authenticated account, and membership changes reach the
 * ProjectDO as upstream's room events (mocked DO: see worker/test/sharing for the real socket effects).
 */
import { describe, expect, it } from 'vitest'
import { setManifestForTesting } from '../../src/pages'
import { setup } from './helpers'

setManifestForTesting({ entrypoints: { 'pages/ide': { assets: { js: [], css: [] } } } } as never)

describe('sharing (Access mode)', () => {
  it('invite → accept as another Access user → privilege change → remove, with room events', async () => {
    const owner = setup()
    const { project_id: pid } = await owner.json('POST', '/project/new', { projectName: 'Access shared' })
    const { invite } = await owner.json('POST', `/project/${pid}/invite`, { email: 'bob@example.com', privileges: 'readAndWrite' })
    expect(owner.dos.emits(pid)).toContainEqual(['project:membership:changed', { invites: true }])
    const { url } = await owner.json('GET', `/project/${pid}/invite/${invite._id}/link`)
    const path = new URL(url).pathname
    // the Share modal hint: Access mode is exposed to the editor
    const page = await (await owner.req('GET', `/project/${pid}`)).text()
    expect(page).toContain('name="ol-cloudleafSharing"')
    expect(page).toContain('&quot;authMode&quot;:&quot;access&quot;')

    const bob = setup({ DEV_USER_EMAIL: 'bob@example.com' })
    const view = await bob.req('GET', path)
    expect(view.status).toBe(200)
    expect(await view.text()).toContain('Join project')
    const acc = await bob.req('POST', `${path}/accept`, undefined, { 'x-requested-with': 'XMLHttpRequest' })
    expect(acc.status).toBe(204) // xhr accept, like upstream
    const me = await bob.json('GET', '/user/personal_info')
    const list = await bob.json('POST', '/api/project', { filters: { sharedWithUser: true } })
    expect(list.projects.map((p: any) => [p.name, p.accessLevel, p.owner.email])).toEqual([['Access shared', 'readWrite', 'dev@example.com']])
    expect(bob.dos.emits(pid)).toContainEqual(['project:membership:changed', { invites: true, members: true }])

    const owner2 = setup()
    expect((await owner2.req('PUT', `/project/${pid}/users/${me.id}`, { privilegeLevel: 'readOnly' })).status).toBe(204)
    expect(owner2.dos.emits(pid)).toContainEqual(['project:collaboratorAccessLevel:changed', { userId: me.id }])
    expect((await owner2.req('DELETE', `/project/${pid}/users/${me.id}`)).status).toBe(204)
    expect(owner2.dos.emits(pid)).toContainEqual(['userRemovedFromProject', me.id])
    const bob2 = setup({ DEV_USER_EMAIL: 'bob@example.com' })
    expect((await bob2.req('GET', `/project/${pid}/members`)).status).toBe(404)
  })
})
