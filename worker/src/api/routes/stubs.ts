/** No-op / empty-shape stubs for P2 endpoints the frontend calls, so nothing 404s noisily. */
import { router } from '../http'

export const stubsApp = router()

const noContent = (c: any) => c.body(null, 204)

stubsApp.get('/system/messages', c => c.json([]))
stubsApp.post('/error/client', noContent)
stubsApp.put('/editingSession/:projectId', noContent)
stubsApp.post('/tutorial/:key/complete', noContent)
stubsApp.post('/tutorial/:key/postpone', noContent)
stubsApp.delete('/notifications/:id', c => c.body(null, 200))
stubsApp.post('/event/:key', noContent)
stubsApp.get('/notifications/preferences/project/:id', c => c.json({}))
stubsApp.post('/notifications/preferences/project/:id', noContent)

// invites/members/leave/transfer: routes/sharing.ts. Access requests are not implemented:
stubsApp.get('/project/:id{[0-9a-f]+}/access-requests', c => c.json({ editAccessRequests: [] }))
stubsApp.post('/project/:id{[0-9a-f]+}/request-access', noContent)
stubsApp.post('/project/:id{[0-9a-f]+}/sharing-updates/join', noContent)
stubsApp.post('/project/:id{[0-9a-f]+}/sharing-updates/view', noContent)

// dropped integrations
stubsApp.get('/user/zotero/*', c => c.json(null, 404))
stubsApp.get('/user/mendeley/*', c => c.json(null, 404))
stubsApp.get('/user/papers/*', c => c.json(null, 404))
stubsApp.get('/git-bridge/personal-access-tokens', c => c.json([]))
stubsApp.get('/login/can-skip-captcha', c => c.json(true))

// identity is Cloudflare Access: sessions page and logout go to Access
stubsApp.get('/user/sessions', c => c.redirect('/user/settings'))
stubsApp.get('/logout', c => c.redirect('/cdn-cgi/access/logout'))
stubsApp.post('/logout', c => c.redirect('/cdn-cgi/access/logout', 303))
