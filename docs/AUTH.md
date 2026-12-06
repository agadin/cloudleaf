# Authentication

Cloudleaf has two sign-in modes, chosen by the `AUTH_MODE` var in `wrangler.jsonc`:

- `access` (default; also used for any value other than `password`): **Cloudflare Access** sits in front
  of the Worker and the Worker verifies the Access JWT.
- `password`: Cloudleaf's **built-in login** (email + password, invite links), for deployments without
  Cloudflare Access.

In both modes every route except static assets and the signed `/internal/*` URLs runs through
`authMiddleware` (`worker/src/api/auth.ts`). It sets the current user and enforces the per-user CSRF token
on every non-GET request (`X-Csrf-Token` header or `_csrf` form field; websocket upgrades excepted).
HTTP pages, the API, the socket.io handshake and websocket (`/socket.io/*`) and the desktop sync API
(`/api/cloudleaf/sync/*`) all accept the same credentials.

## Access mode

The Worker reads the JWT from the `Cf-Access-Jwt-Assertion` header (or the `CF_Authorization` cookie). It
verifies the signature against `${ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`, the issuer and
`aud = ACCESS_AUD`, then creates the user row on first sight. Sign-out goes to `/cdn-cgi/access/logout`.

Setting it up (Zero Trust dashboard, once):

1. Zero Trust → Access → Applications → Add an application → **Self-hosted**.
2. Application domain: your Cloudleaf hostname (whole host, no path).
3. Policy: Allow → Include → Emails → your address (add co-authors here later).
4. Identity providers: One-time PIN works out of the box; GitHub, Google etc. are optional.
5. Copy the application's **Application Audience (AUD) Tag** into `ACCESS_AUD`, and your team domain
   (`https://<team>.cloudflareaccess.com`) into `ACCESS_TEAM_DOMAIN`. Neither is a secret; every JWT is
   still verified. Deploy.

With `ACCESS_AUD` and `DEV_USER_EMAIL` both empty, every request is refused (fail closed).

### Dev login (`DEV_USER_EMAIL`)

Only in Access mode, and only when `ACCESS_AUD` is empty: every request is treated as the user
`DEV_USER_EMAIL`. This is for `wrangler dev` (`.dev.vars`) and for the Mac app's local server, which binds
to 127.0.0.1 and checks the Host header. Never set it on a deployment. Password mode ignores it.

## Password mode

### First run: `/setup-admin`

While no administrator exists, `/login` and every page redirect to `/setup-admin`. Creating the
administrator requires the **setup token**: the `SETUP_TOKEN` secret, which `scripts/setup.mjs` generates and
prints once. Without the token, a visitor who finds a fresh instance cannot claim it. Wrong tokens count
toward a per-IP limit (10 per 15 minutes, then a 30-minute lock). Once an administrator exists, the page
redirects to `/login` and POSTs are ignored, token or not. If the email already belongs to a user (for
example from earlier Access-mode use), that user becomes the administrator and keeps their projects.

### Users

- **Invite** (administrator, Settings → Account → Users, or `/admin/users`): enter an email address and get
  a link `https://<host>/invite/<token>`, valid for 7 days and usable once. Cloudleaf sends no email; send the
  link yourself. The invitee picks a name and password and is signed in. A new invite for the same address
  replaces the old link. Pending invites can be cancelled.
- **Password reset**: the administrator creates a reset link (`/reset/<token>`, valid for 24 hours, usable
  once). Using it signs the user out everywhere. There is no self-service "forgot password", because that
  would need email.
- **Change password** (Settings → Account → Password, `/user/password`) asks for the current password and
  signs out the user's other sessions.
- **Remove access** deletes the user's password, sessions and pending links. Their projects stay, and a
  reset link restores access.
- Invited users are regular users. Only the administrator created by `/setup-admin` can manage users.
  Every user has their own projects and can share them from the Share menu (see "Project sharing" below).

### Project sharing

- The owner invites by email in the Share menu and picks a role (Viewer, Reviewer, Editor). No email is
  sent: use **Copy invite link** and send it yourself. Links are single-use and expire after 30 days;
  **Resend** makes a new link and kills the old one.
- The link opens a "Join project" page. In password mode a logged-out visitor is asked to log in first;
  if the administrator ticked "Also let them create a Cloudleaf account", someone without an account can
  sign up for exactly that address on the same page.
- In Access mode the invitee must also be allowed by your Cloudflare Access policy.
- Owners can change roles, remove people and transfer ownership; collaborators can leave. Changes apply
  live: a downgraded editor turns read-only, a removed one is disconnected.
- Read-only/edit "anyone with the link" sharing is disabled.

### Sessions

- Cookie **`cloudleaf_session`**: 256-bit random value with `HttpOnly; SameSite=Lax; Path=/; Secure`.
  `Secure` is left off only for plain-HTTP loopback in local dev. The database stores only its SHA-256
  (`auth_sessions`).
- Lifetime: 30 days absolute, 14 days idle. Expired rows are deleted when seen and on each login.
- Logout: `POST /logout` with the CSRF token (the navbar form) or `GET /logout` (the Settings button).
  Either deletes the session row and clears the cookie.
- Unauthenticated requests: browser page navigations redirect to `/login?redir=<path>` (local paths
  only); API, socket.io and other requests get `401 {"message":"not logged in"}`.

### Login protection

- Passwords: at least 10 characters (at most 1024), not equal to the email.
- Hashing (`worker/src/auth/crypto.ts`): PBKDF2-HMAC-SHA256 with a 16-byte per-user salt, **600 000
  iterations** run as 6 chained rounds of 100 000. Stored as `pbkdf2-sha256$100000x6$<salt>$<hash>`. The
  Workers runtime has historically capped a single PBKDF2 call at 100 000 iterations, so the work is
  chained; an attacker still pays all 600 000 iterations per guess. One hash costs a few tens of ms of CPU,
  well inside the Workers Paid CPU budget. It would not fit the Free plan's 10 ms, but Cloudleaf needs Paid
  anyway. Weaker hashes are upgraded on the next successful login.
- Comparisons are constant-time. An unknown email runs a dummy hash, so the response and its timing match
  a wrong password. Every failure says "Incorrect email or password."
- Rate limits (`auth_rate_limits`, keyed by a hash of IP+email and of IP; IP from `CF-Connecting-IP`):
  5 failures per IP+email, or 30 per IP, within 15 minutes lock that key for 15 minutes. The lock applies
  even to the correct password and doesn't reveal whether the account exists.
- CSRF: logged-in forms (password change, admin actions, logout) use the existing per-user CSRF token.
  Pre-login POSTs (`/login`, `/setup-admin`, invite and reset forms) have no user yet. They require a
  same-origin `Origin` header, or no cross-site `Sec-Fetch-Site`, which blocks login CSRF from other sites.
- Auth pages are served with a strict Content-Security-Policy and `X-Frame-Options: DENY`.

### Data (migration `worker/migrations/1000_password_auth.sql`)

`auth_credentials` (password hash, admin flag), `auth_sessions`, `auth_tokens` (invite and reset links,
hashed), `auth_rate_limits`. These tables are unused in Access mode. `users.is_admin` is not used for
authorization.

## Desktop app (cloud sync sign-in)

The Mac app signs in by opening the server in a webview and capturing cookies for the server's host:

- Access mode: `CF_Authorization` (the Access JWT).
- Password mode: **`cloudleaf_session`**. The user logs in at `/login` inside the webview; any valid
  session cookie works for `/api/cloudleaf/sync/*`.

`GET /api/cloudleaf/sync/session` returns `authCookies`, the cookie names to keep: `["cloudleaf_session"]`,
`["CF_Authorization"]`, or `[]` for dev login. When the session ends (logout, expiry, password change or
reset, access removed), the sync API answers **401** in password mode (Access mode: 403 or an Access
redirect). The app should then ask the user to sign in again. Writes need the `csrfToken` from the same
`session` response.

The app's local server must always run in Access mode with an empty `ACCESS_AUD` (dev login), whatever
`AUTH_MODE` the cloud deployment uses. `desktop/local-server/gen-config.mjs` should force
`AUTH_MODE: "access"` in the generated vars.

## Switching modes

- Access → password: set `AUTH_MODE` to `password`, set a `SETUP_TOKEN` secret, deploy, then visit
  `/setup-admin` with your existing email to keep your projects. Remove the Access application or keep it
  as an extra layer. If you keep it, people need to pass both.
- Password → access: set `AUTH_MODE` to `access` and configure Access. Users are matched by email, so
  everyone keeps their projects. Password data stays in D1, unused.
