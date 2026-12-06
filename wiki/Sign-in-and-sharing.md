# Sign-in and sharing

Cloudleaf has two sign-in modes, set with `AUTH_MODE`. Full details and security notes:
[docs/AUTH.md](https://github.com/agadin/cloudleaf/blob/main/docs/AUTH.md).

## Cloudflare Access versus password mode

| | `access` | `password` |
|---|---|---|
| Default on | Cloudflare (`AUTH_MODE` unset or any value other than `password`) | Docker self-host |
| Who checks identity | Cloudflare Access (Zero Trust) in front of the Worker; the Worker verifies the Access JWT | Cloudleaf itself |
| Login methods | One-time PIN by email, GitHub, Google, SAML… | Email and password |
| Extra setup | One Access application in the Zero Trust dashboard | None |
| Adding people | Add their email to the Access policy | Invite link from Settings → Account → Users |
| Cost | The Zero Trust free plan covers up to 50 users | - |

### Setting up Access

In the Zero Trust dashboard, once:

1. Zero Trust → Access → Applications → Add an application → **Self-hosted**.
2. Application domain: your Cloudleaf hostname (whole host, no path).
3. Policy: Allow → Include → Emails → your address (add co-authors here later).
4. Identity providers: One-time PIN works out of the box; GitHub, Google etc. are optional.
5. Copy the **Application Audience (AUD) Tag** into `ACCESS_AUD` and your team domain
   (`https://<team>.cloudflareaccess.com`) into `ACCESS_TEAM_DOMAIN`, then deploy.

Until both are set, every request is refused. On Docker, Access works when Cloudflare Access is in front, for
example through a Cloudflare Tunnel.

### Switching modes

- **Access to password**: set `AUTH_MODE` to `password`, set a `SETUP_TOKEN`, deploy, then visit `/setup-admin`
  with your existing email to keep your projects.
- **Password to Access**: set `AUTH_MODE` to `access` and configure Access. Users are matched by email, so everyone
  keeps their projects.

## First administrator (password mode)

1. Get a setup token: `scripts/setup.mjs` generates `SETUP_TOKEN` and prints it once (Cloudflare); on Docker you
   put it in `selfhost/.env` (at least 16 characters, e.g. `openssl rand -hex 24`).
2. Open `https://<your-domain>/setup-admin`, enter the token, and create the administrator.

While no administrator exists, every page redirects to `/setup-admin`. Without the token, nobody who finds a fresh
instance can claim it; wrong tokens count toward a per-IP limit. Once an administrator exists, the page closes for
good. If the email already belongs to a user (for example from earlier Access-mode use), that user becomes the
administrator and keeps their projects.

## Inviting users (password mode)

- The administrator invites people from **Settings → Account → Users** (or `/admin/users`) and gets a link
  `https://<host>/invite/<token>`, valid for 7 days and usable once. Cloudleaf sends no email: send the link
  yourself. The invitee picks a name and password.
- **Password reset**: the administrator creates a reset link (valid 24 hours, usable once). There is no
  self-service "forgot password".
- **Change password**: Settings → Account → Password.
- **Remove access** deletes the user's password and sessions. Their projects stay.
- Passwords need at least 10 characters. Repeated failed logins lock the email/IP for 15 minutes.

In Access mode, people are added through the Access policy instead.

## Sharing a project

- The owner opens the **Share** menu, enters an email and picks a role. Cloudleaf sends no email: use **Copy invite
  link** and send it yourself. Links are single-use and expire after 30 days; **Resend** makes a new link and kills
  the old one.
- The link opens a "Join project" page. In password mode a logged-out visitor is asked to log in first. If the
  instance administrator ticked "Also let them create a Cloudleaf account", someone without an account can sign up for exactly that
  address on the same page.
- In Access mode, the invitee must also be allowed by your Access policy.
- "Anyone with the link" sharing is disabled.

### Roles

| Role | Can |
|---|---|
| Viewer | Read-only access |
| Reviewer | Read and comment; their edits are recorded as tracked changes |
| Editor | Edit the project |
| Owner | Everything, including sharing, role changes and ownership transfer |

### Changing access and transferring ownership

Owners can change roles, remove people and **transfer ownership** from the Share menu; collaborators can leave.
Changes apply live: a downgraded editor turns read-only and a removed one is disconnected.

## Sessions

Password-mode sessions last 30 days at most, or 14 days without use. Changing your password signs out your other
sessions; a reset signs the user out everywhere.

## The Mac app

The Mac app signs in by showing your server's normal login page once (Access or password) and keeps the login
cookie in the macOS Keychain. See [Mac app](Mac-app).
