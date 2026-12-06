# Self-hosting Cloudleaf

Cloudleaf runs entirely in your own Cloudflare account: one Worker (with Durable Objects), a D1 database,
an R2 bucket, Workers AI, and one on-demand compile container. This guide takes you from a fresh clone to a
running instance.

## Prerequisites

- A Cloudflare account on the **Workers Paid** plan ($5/month). Durable Objects with SQLite storage and
  Containers are not available on the Free plan.
- A domain on that account (recommended), or your `workers.dev` subdomain.
- Node.js 20+ and npm; `corepack` (ships with Node) for the frontend's Yarn.
- Docker, running, the first time you deploy (Wrangler builds the compile image from `compiler/Dockerfile`).
- The upstream Overleaf Extended CE sources for the compile image:
  `git clone https://github.com/yu-i-i/overleaf-cep upstream/overleaf-cep`.

## 1. Install and build

```sh
npm ci
(cd frontend && corepack enable && yarn install && yarn build)   # → frontend/dist
npx wrangler login
```

## 2. Run the setup script

```sh
node scripts/setup.mjs                 # interactive
node scripts/setup.mjs --dry-run       # print every command, change nothing
node scripts/setup.mjs --yes --domain latex.example.com --auth password --deploy
```

What it does, in order (each step is idempotent, so re-running is safe):

1. Checks your Wrangler login (`wrangler whoami`) and picks the account (`--account-id` if you have several).
2. Creates the D1 database and R2 bucket (named after `--name`, default `cloudleaf`), or reuses them.
3. Writes **`wrangler.jsonc`** from `wrangler.example.jsonc` with your account id, database id, domain,
   auth mode and origin. This file is gitignored: it is *your* deployment config. Keep a private copy.
   An existing `wrangler.jsonc` is only replaced with `--force`.
4. Generates `SIGNING_KEY`, `GITHUB_TOKEN_KEY` and `BACKUP_KEY_WRAP` and stores them with
   `wrangler secret put` (piped on stdin; never printed or written to disk). Secrets that already exist are
   **kept**: rotating `GITHUB_TOKEN_KEY` or `BACKUP_KEY_WRAP` would make stored GitHub tokens and backup
   keys unreadable. In password mode it also sets a fresh one-time `SETUP_TOKEN` and prints it.
5. Applies the D1 migrations (`wrangler d1 migrations apply <name> --remote`).
6. With `--deploy` (or "y" at the prompt): `wrangler deploy`. Otherwise it prints the remaining steps.

Options: `node scripts/setup.mjs --help`. Without a custom domain, pass `--workers-dev <your-subdomain>`;
the app then lives at `https://<name>.<subdomain>.workers.dev`.

## 3. Choose how people sign in

Set with `--auth` (stored as the `AUTH_MODE` var). Details and security notes: [AUTH.md](AUTH.md).

| | `access` (default) | `password` |
|---|---|---|
| Who checks identity | Cloudflare Access (Zero Trust) in front of the Worker | Cloudleaf itself |
| Login methods | One-time PIN by email, GitHub, Google, SAML… | email + password |
| Extra setup | one Access application in the Zero Trust dashboard | none |
| Adding people | add their email to the Access policy | invite link from Settings → Account → Users |
| Cost | Zero Trust free plan covers up to 50 users | — |

**Access:** setup prints the dashboard steps. Paste the team domain and the application's AUD tag when it
asks (or later: `--force --access-team … --access-aud …`, or edit the two vars in `wrangler.jsonc` and
redeploy). Until both are set, the Worker refuses every request.

**Password:** after deploying, open `https://<your-domain>/setup-admin`, enter the setup token printed by
the script, and create the administrator. The page closes for good once an administrator exists.

## 4. Deploy

```sh
npx wrangler deploy
```

The custom domain is attached on deploy (`routes` with `custom_domain: true`; the zone must be in the same
account). The first deploy builds and pushes the compile image (a few GB; takes a while). Later deploys
reuse it unless `compiler/` changes.

## Costs

- Workers Paid: $5/month base, including generous Workers, Durable Objects and D1 usage.
- Compile container (1 vCPU / 3 GiB): billed only while awake; it sleeps after the idle timeout
  (Settings → Compiler). Each wake costs a fraction of a cent and light use stays mostly inside the
  included allowance.
- Workers AI: pay per use, roughly 3–8¢ per hour of active AI use (Settings → Usage & costs).
- D1, R2 and Durable Object storage: cents for personal use.

## Updating

```sh
git pull
npm ci && (cd frontend && yarn install && yarn build)
npx wrangler d1 migrations apply <name> --remote
npx wrangler deploy
```

Read `CHANGELOG.md` first; new configuration keys appear in `wrangler.example.jsonc` — copy them into
your `wrangler.jsonc` (or re-run `node scripts/setup.mjs --force`, which re-renders it from the template
and keeps your resources and secrets; check the Access vars afterwards).

## Backups and restore

- Settings → Backups: encrypted (AES-256-GCM) backups of all projects to a GitHub repository, on a
  schedule or on demand, with restore from the same page.
- Recovery without Cloudleaf: `node tools/clbak-decrypt.mjs <manifest.json|part001|file.clbak> --key <recovery key>`
  (or `--passphrase`).
- D1 itself has Time Travel (`npx wrangler d1 time-travel restore <name> --timestamp …`), and per-project
  history lives in each project's Durable Object.

## Local development

```sh
node scripts/setup.mjs --local          # wrangler.jsonc with placeholders + .dev.vars with random local secrets
npx wrangler d1 migrations apply cloudleaf --local
npx wrangler dev --enable-containers=false      # add Docker + drop the flag to compile
```

In Access mode `.dev.vars` sets `DEV_USER_EMAIL` with an empty `ACCESS_AUD`: you are signed in as that
user without a login (dev only — never set `DEV_USER_EMAIL` on a deployment). With `--local --auth password`
it writes a `SETUP_TOKEN` instead and you go through `/setup-admin`.

If your `wrangler.jsonc` has a custom-domain route, `wrangler dev` presents requests to the Worker with that
hostname; add `--local-upstream localhost:8787` (your dev port) so generated links (invites, reset links)
point at your dev server.

Tests: `npx tsc -p .`, the vitest suites listed in the README, and `node --test scripts/test/*.test.mjs`.

## Troubleshooting

- **Lost the setup token** (password mode, before the admin exists): `npx wrangler secret put SETUP_TOKEN`
  with a new random value (at least 16 characters).
- **Locked out administrator**: remove the admin's password and reopen `/setup-admin`:
  `npx wrangler d1 execute <name> --remote --command "DELETE FROM auth_credentials WHERE is_admin = 1"`, then set a
  new `SETUP_TOKEN` as above. Projects are untouched; signing up again with the same email keeps them.
- **Every request returns 403** in Access mode: `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` are empty or wrong.
