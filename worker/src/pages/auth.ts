/**
 * Server-rendered pages of the built-in password login (AUTH_MODE=password): login, first-run admin setup,
 * invite acceptance, password reset/change, user administration. Self-contained HTML + inline CSS (no
 * webpack bundle), Cloudleaf orange theme and logo, so they work before/without the frontend build.
 */
import { escapeHtml, htmlResponse } from './html'

const CSS = `
:root{--cl-orange:#f38020;--cl-orange-hover:#e0700f;--cl-on-accent:#1f1300;--cl-accent-text:#b54a06;--fg:#1b222c;--muted:#5b6472;--bg:#f6f7f9;--card:#fff;--border:#dfe3e8;--danger:#b42318;--ok:#1a7f37}
@media (prefers-color-scheme:dark){:root{--fg:#e8ebef;--muted:#a4adba;--bg:#11161d;--card:#1b222c;--border:#2c3542;--cl-accent-text:#fbb57a;--danger:#ff8a80;--ok:#4cc38a}}
*{box-sizing:border-box}
html,body{margin:0;min-height:100%;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
main{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:32px 16px}
.card{width:100%;max-width:400px;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:28px 28px 24px;box-shadow:0 1px 3px rgba(0,0,0,.06)}
.card.wide{max-width:860px}
.logo{display:block;margin:0 auto 20px;height:40px}
h1{font-size:20px;margin:0 0 6px;text-align:center}
p.lead{margin:0 0 18px;text-align:center;color:var(--muted)}
label{display:block;font-weight:600;font-size:13px;margin:14px 0 4px}
input[type=email],input[type=password],input[type=text]{width:100%;padding:9px 11px;font:inherit;color:var(--fg);background:var(--card);border:1px solid var(--border);border-radius:8px}
input:focus{outline:2px solid #d9650b;outline-offset:1px;border-color:#d9650b}
button,.btn{display:inline-block;margin-top:18px;width:100%;padding:10px 14px;font:inherit;font-weight:600;border:0;border-radius:8px;background:var(--cl-orange);color:var(--cl-on-accent);cursor:pointer;text-align:center;text-decoration:none}
button:hover,.btn:hover{background:var(--cl-orange-hover)}
button.secondary{background:transparent;color:var(--fg);border:1px solid var(--border)}
button.small{width:auto;margin:0;padding:5px 10px;font-size:13px}
.row-actions{display:flex;gap:6px;flex-wrap:wrap}
.row-actions form{margin:0}
.msg{padding:10px 12px;border-radius:8px;margin:0 0 14px;font-size:14px}
.msg.error{background:rgba(180,35,24,.08);color:var(--danger);border:1px solid rgba(180,35,24,.25)}
.msg.ok{background:rgba(26,127,55,.08);color:var(--ok);border:1px solid rgba(26,127,55,.25)}
.hint{font-size:13px;color:var(--muted);margin:6px 0 0}
a{color:var(--cl-accent-text)}
.foot{margin-top:18px;font-size:12px;color:var(--muted);text-align:center}
.foot a{color:var(--muted)}
table{width:100%;border-collapse:collapse;font-size:14px;margin-top:8px}
th,td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--border);vertical-align:middle}
th{font-size:12px;text-transform:uppercase;letter-spacing:.03em;color:var(--muted)}
.link-box{word-break:break-all;font-family:ui-monospace,Menlo,monospace;font-size:13px;padding:10px;background:var(--bg);border:1px dashed var(--border);border-radius:8px}
.inline{display:flex;gap:8px;align-items:flex-end}.inline>div{flex:1}.inline button{width:auto;margin:0}
h2{font-size:16px;margin:24px 0 4px}
.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}.top a{font-size:14px}
`

export interface AuthPageCommon {
  sourceUrl: string
}

function layout(title: string, inner: string, common: AuthPageCommon, opts: { wide?: boolean; status?: number } = {}): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="same-origin">
<title>${escapeHtml(title)} - Cloudleaf</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<meta name="theme-color" content="#F38020">
<style>${CSS}</style>
</head>
<body>
<main id="main-content">
<div class="card${opts.wide ? ' wide' : ''}">
<img class="logo" src="/img/cloudleaf/logo.svg" alt="Cloudleaf" width="171" height="40">
${inner}
</div>
<div class="foot">Cloudleaf is free software under the AGPL-3.0, based on Overleaf. <a href="${escapeHtml(common.sourceUrl)}" rel="noopener" target="_blank">Source code</a></div>
</main>
</body>
</html>`
  const res = htmlResponse(html, opts.status ?? 200)
  res.headers.set('X-Frame-Options', 'DENY')
  res.headers.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
  return res
}

const msg = (error?: string | null, ok?: string | null) =>
  (error ? `<div class="msg error" role="alert">${escapeHtml(error)}</div>` : '') + (ok ? `<div class="msg ok" role="status">${escapeHtml(ok)}</div>` : '')
const hidden = (name: string, value: string | undefined | null) => (value ? `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">` : '')

export function renderLoginPage(common: AuthPageCommon, o: { email?: string; error?: string | null; notice?: string | null; redir?: string | null; status?: number }) {
  return layout(
    'Log in',
    `<h1>Log in to Cloudleaf</h1>
${msg(o.error, o.notice)}
<form method="POST" action="/login" novalidate>
${hidden('redir', o.redir)}
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="username" required autofocus value="${escapeHtml(o.email ?? '')}">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Log in</button>
</form>
<p class="hint">Forgot your password? Ask your Cloudleaf administrator for a reset link.</p>`,
    common,
    { status: o.status },
  )
}

export function renderSetupAdminPage(common: AuthPageCommon, o: { email?: string; firstName?: string; lastName?: string; error?: string | null; tokenConfigured: boolean; status?: number }) {
  if (!o.tokenConfigured) {
    return layout(
      'Set up Cloudleaf',
      `<h1>Set up Cloudleaf</h1>
<div class="msg error">This instance has no administrator yet, and the <code>SETUP_TOKEN</code> secret is not set.</div>
<p>Run <code>node scripts/setup.mjs</code> again, or set one yourself with <code>npx wrangler secret put SETUP_TOKEN</code>, then reload this page.</p>`,
      common,
      { status: o.status ?? 503 },
    )
  }
  return layout(
    'Set up Cloudleaf',
    `<h1>Create the administrator</h1>
<p class="lead">This instance has no users yet. Enter the setup token printed by <code>scripts/setup.mjs</code>.</p>
${msg(o.error)}
<form method="POST" action="/setup-admin" novalidate>
<label for="setup_token">Setup token</label>
<input id="setup_token" name="setup_token" type="password" autocomplete="off" required autofocus>
<label for="email">Your email</label>
<input id="email" name="email" type="email" autocomplete="username" required value="${escapeHtml(o.email ?? '')}">
<div class="inline"><div><label for="first_name">First name</label><input id="first_name" name="first_name" type="text" autocomplete="given-name" value="${escapeHtml(o.firstName ?? '')}"></div>
<div><label for="last_name">Last name</label><input id="last_name" name="last_name" type="text" autocomplete="family-name" value="${escapeHtml(o.lastName ?? '')}"></div></div>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="new-password" required minlength="10">
<label for="password2">Repeat password</label>
<input id="password2" name="password2" type="password" autocomplete="new-password" required minlength="10">
<p class="hint">At least 10 characters.</p>
<button type="submit">Create administrator</button>
</form>`,
    common,
    { status: o.status },
  )
}

/** Invite acceptance (kind=invite) and password reset (kind=reset) share one form. */
export function renderSetPasswordPage(
  common: AuthPageCommon,
  o: { kind: 'invite' | 'reset'; token: string; email: string; error?: string | null; firstName?: string; lastName?: string; status?: number },
) {
  const invite = o.kind === 'invite'
  const action = `/${o.kind}/${encodeURIComponent(o.token)}`
  return layout(
    invite ? 'Join Cloudleaf' : 'Reset password',
    `<h1>${invite ? 'You’re invited to Cloudleaf' : 'Choose a new password'}</h1>
<p class="lead">${escapeHtml(o.email)}</p>
${msg(o.error)}
<form method="POST" action="${escapeHtml(action)}" novalidate>
${
  invite
    ? `<div class="inline"><div><label for="first_name">First name</label><input id="first_name" name="first_name" type="text" autocomplete="given-name" value="${escapeHtml(o.firstName ?? '')}"></div>
<div><label for="last_name">Last name</label><input id="last_name" name="last_name" type="text" autocomplete="family-name" value="${escapeHtml(o.lastName ?? '')}"></div></div>`
    : ''
}
<input type="email" name="username" autocomplete="username" value="${escapeHtml(o.email)}" hidden readonly>
<label for="password">${invite ? 'Password' : 'New password'}</label>
<input id="password" name="password" type="password" autocomplete="new-password" required minlength="10" autofocus>
<label for="password2">Repeat password</label>
<input id="password2" name="password2" type="password" autocomplete="new-password" required minlength="10">
<p class="hint">At least 10 characters.</p>
<button type="submit">${invite ? 'Create account' : 'Set password'}</button>
</form>`,
    common,
    { status: o.status },
  )
}

export function renderAuthMessagePage(common: AuthPageCommon, o: { title: string; message: string; link?: { href: string; label: string }; status?: number }) {
  return layout(
    o.title,
    `<h1>${escapeHtml(o.title)}</h1><p class="lead">${escapeHtml(o.message)}</p>${o.link ? `<a class="btn" href="${escapeHtml(o.link.href)}">${escapeHtml(o.link.label)}</a>` : ''}`,
    common,
    { status: o.status },
  )
}

export function renderChangePasswordPage(common: AuthPageCommon, o: { email: string; csrfToken: string; error?: string | null; notice?: string | null; status?: number }) {
  return layout(
    'Change password',
    `<div class="top"><a href="/settings">← Settings</a><span></span></div>
<h1>Change password</h1>
<p class="lead">${escapeHtml(o.email)}</p>
${msg(o.error, o.notice)}
<form method="POST" action="/user/password" novalidate>
${hidden('_csrf', o.csrfToken)}
<input type="email" name="username" autocomplete="username" value="${escapeHtml(o.email)}" hidden readonly>
<label for="current_password">Current password</label>
<input id="current_password" name="current_password" type="password" autocomplete="current-password" required autofocus>
<label for="password">New password</label>
<input id="password" name="password" type="password" autocomplete="new-password" required minlength="10">
<label for="password2">Repeat new password</label>
<input id="password2" name="password2" type="password" autocomplete="new-password" required minlength="10">
<p class="hint">At least 10 characters. Other devices are signed out.</p>
<button type="submit">Change password</button>
</form>`,
    common,
    { status: o.status },
  )
}

export interface AdminUserView {
  id: string
  email: string
  name: string
  isAdmin: boolean
  hasPassword: boolean
  lastLoggedIn: string | null
  isSelf: boolean
}
export interface AdminInviteView {
  email: string
  expires: string
}

export function renderAdminUsersPage(
  common: AuthPageCommon,
  o: {
    csrfToken: string
    users: AdminUserView[]
    invites: AdminInviteView[]
    generated?: { label: string; url: string } | null
    error?: string | null
    notice?: string | null
    status?: number
  },
) {
  const csrf = hidden('_csrf', o.csrfToken)
  const rows = o.users
    .map(
      u => `<tr>
<td><span translate="no">${escapeHtml(u.email)}</span>${u.name ? `<br><span class="hint">${escapeHtml(u.name)}</span>` : ''}</td>
<td>${u.isAdmin ? 'Admin' : u.hasPassword ? 'User' : '<span class="hint">No login</span>'}</td>
<td>${u.lastLoggedIn ? escapeHtml(u.lastLoggedIn.slice(0, 10)) : '—'}</td>
<td><div class="row-actions">
<form method="POST" action="/admin/users/${u.id}/reset">${csrf}<button class="small secondary" type="submit">Reset link</button></form>
${u.isSelf || !u.hasPassword ? '' : `<form method="POST" action="/admin/users/${u.id}/revoke">${csrf}<button class="small secondary" type="submit" title="Signs the user out and removes their password; their projects stay">Remove access</button></form>`}
</div></td></tr>`,
    )
    .join('\n')
  const invites = o.invites.length
    ? `<h2>Pending invites</h2><table><thead><tr><th>Email</th><th>Expires</th><th></th></tr></thead><tbody>${o.invites
        .map(
          i => `<tr><td translate="no">${escapeHtml(i.email)}</td><td>${escapeHtml(i.expires.slice(0, 16).replace('T', ' '))} UTC</td>
<td><form method="POST" action="/admin/invites/delete">${csrf}${hidden('email', i.email)}<button class="small secondary" type="submit">Cancel</button></form></td></tr>`,
        )
        .join('')}</tbody></table>`
    : ''
  return layout(
    'Users',
    `<div class="top"><a href="/settings">← Settings</a><a href="/project">Projects</a></div>
<h1>Users</h1>
<p class="lead">Invite people to this Cloudleaf. Links are shown once: send them yourself (Cloudleaf sends no email).</p>
${msg(o.error, o.notice)}
${o.generated ? `<div class="msg ok"><strong>${escapeHtml(o.generated.label)}</strong><div class="link-box" id="generated-link">${escapeHtml(o.generated.url)}</div></div>` : ''}
<form method="POST" action="/admin/users/invite" class="inline" novalidate>
${csrf}
<div><label for="invite_email">Invite by email</label><input id="invite_email" name="email" type="email" required placeholder="name@example.com"></div>
<button type="submit">Create invite link</button>
</form>
<p class="hint">Invite links expire after 7 days, reset links after 24 hours. Each works once.</p>
<h2>Accounts</h2>
<table><thead><tr><th>User</th><th>Role</th><th>Last login</th><th></th></tr></thead><tbody>${rows}</tbody></table>
${invites}`,
    common,
    { wide: true, status: o.status },
  )
}

// ---------- project invites (worker/src/api/routes/sharing.ts) ----------
// Upstream equivalents: project/invite/show(-legacy).pug ("Join project") and not-valid(-legacy).pug.

const ROLE_TEXT: Record<string, string> = {
  readAndWrite: 'edit',
  review: 'review',
  readOnly: 'view',
}

export type ProjectInvitePageView =
  | { kind: 'invalid'; loggedIn: boolean; status?: number }
  | {
      kind: 'join'
      projectName: string
      ownerName: string
      privileges: string
      action: string // POST target (…/accept)
      csrfToken: string
      userEmail: string
      inviteEmail: string
      status?: number
    }
  | {
      kind: 'login'
      projectName: string
      ownerName: string
      privileges: string
      loginHref: string
      inviteEmail: string
      /** password mode, invite created by the instance admin with "also create an account" ticked, no account yet */
      signup?: { action: string; firstName?: string; lastName?: string; error?: string | null }
      status?: number
    }

export function renderProjectInvitePage(common: AuthPageCommon, v: ProjectInvitePageView) {
  if (v.kind === 'invalid') {
    return layout(
      'Invalid invite',
      `<h1>Invite not valid</h1>
<p class="lead">This invite link has expired, was revoked, or was already used. Ask the project owner for a new link.</p>
<a class="btn" href="${v.loggedIn ? '/project' : '/login'}">${v.loggedIn ? 'Go to your projects' : 'Go to log in'}</a>`,
      common,
      { status: v.status ?? 404 },
    )
  }
  const role = ROLE_TEXT[v.privileges] ?? 'view'
  const intro = `<h1>Join project</h1>
<p class="lead"><strong>${escapeHtml(v.ownerName)}</strong> invited you to ${escapeHtml(role)} <strong translate="no">${escapeHtml(v.projectName)}</strong>.</p>`
  if (v.kind === 'join') {
    const other = v.userEmail.toLowerCase() !== v.inviteEmail.toLowerCase()
    return layout(
      'Join project',
      `${intro}
<form method="POST" action="${escapeHtml(v.action)}">
${hidden('_csrf', v.csrfToken)}
<button type="submit">Join project</button>
</form>
<p class="hint">You are signed in as <span translate="no">${escapeHtml(v.userEmail)}</span>.${
        other ? ` The invite was sent to <span translate="no">${escapeHtml(v.inviteEmail)}</span>; anyone with this link can accept it once.` : ''
      }</p>`,
      common,
      { status: v.status },
    )
  }
  const signup = v.signup
  return layout(
    'Join project',
    `${intro}
<a class="btn" href="${escapeHtml(v.loginHref)}">Log in to accept</a>
${
  signup
    ? `<h2>New to Cloudleaf?</h2>
<p class="hint">Create your account for <span translate="no">${escapeHtml(v.inviteEmail)}</span> and join the project.</p>
${msg(signup.error)}
<form method="POST" action="${escapeHtml(signup.action)}" novalidate>
<div class="inline"><div><label for="first_name">First name</label><input id="first_name" name="first_name" type="text" autocomplete="given-name" value="${escapeHtml(signup.firstName ?? '')}"></div>
<div><label for="last_name">Last name</label><input id="last_name" name="last_name" type="text" autocomplete="family-name" value="${escapeHtml(signup.lastName ?? '')}"></div></div>
<input type="email" name="username" autocomplete="username" value="${escapeHtml(v.inviteEmail)}" hidden readonly>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="new-password" required minlength="10">
<label for="password2">Repeat password</label>
<input id="password2" name="password2" type="password" autocomplete="new-password" required minlength="10">
<p class="hint">At least 10 characters.</p>
<button type="submit" class="secondary">Create account and join</button>
</form>`
    : `<p class="hint">No account yet? Accounts on this Cloudleaf are created by its administrator. Ask them to invite <span translate="no">${escapeHtml(
        v.inviteEmail,
      )}</span> to Cloudleaf, then open this link again.</p>`
}`,
    common,
    { status: v.status },
  )
}
