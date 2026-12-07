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
4. Generates `SIGNING_KEY`, `GITHUB_TOKEN_KEY`, `BACKUP_KEY_WRAP` and `AI_KEY_SECRET` and stores them with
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

## AI providers

The AI assistant (inline suggestions, chat, commands such as "Fix with AI") can run on:

| Provider | `AI_PROVIDER` | Notes |
|---|---|---|
| Cloudflare Workers AI | `workers-ai` | Default when the `ai` binding exists. No API key; billed to your Cloudflare account. |
| Any OpenAI-compatible Chat Completions API | `openai` | OpenAI, OpenRouter, Groq, Together, Mistral, and local servers: Ollama (`http://localhost:11434/v1`), LM Studio (`http://localhost:1234/v1`), llama.cpp `llama-server`. Streaming via SSE; API key optional. |
| Anthropic Messages API | `anthropic` | `https://api.anthropic.com/v1`; defaults `claude-haiku-5-5` (inline) and `claude-sonnet-5-5` (chat, commands). |
| Off | `none` | AI features answer "AI is turned off"; inline suggestions stay empty. |

If you set nothing, nothing changes: with the `ai` binding the deployment uses Workers AI with
`AI_MODEL_INLINE` / `AI_MODEL_SMART` exactly as before; without it AI is off.

Deployment defaults (wrangler vars, see `wrangler.example.jsonc`):

- `AI_PROVIDER`, `AI_BASE_URL` (for `openai`/`anthropic`), `AI_MODEL_COMPLETE`, `AI_MODEL_CHAT`, `AI_MODEL_COMMANDS`.
- Secret `AI_API_KEY`: the key of `AI_PROVIDER`. It is only ever sent to the deployment's own endpoint, never to a
  base URL a user typed in.
- Secret `AI_KEY_SECRET` (`scripts/setup.mjs` creates it; by hand: any 32+ random characters, e.g. `openssl rand -hex 32`): enables per-user API keys,
  stored AES-256-GCM-encrypted in D1 with a key derived from it (HKDF). Without it users can still pick
  providers that need no key (local servers) or use the deployment key. Keys are write-only: Settings shows
  only the last 4 characters. Changing `AI_KEY_SECRET` invalidates stored keys (users re-enter them).
- `AI_ALLOW_CUSTOM_ENDPOINTS=1`: lets every user enter any `http(s)` base URL. Otherwise only admins can
  (password mode: the instance admin; Access mode: every Access user, since all are trusted owners), and
  everyone else is limited to the deployment's `AI_BASE_URL` and the official URLs of OpenAI, OpenRouter,
  Groq, Together, Mistral and Anthropic. Other URL schemes are always rejected.

Example, Anthropic for everything:

```sh
npx wrangler secret put AI_API_KEY        # your Anthropic key
# wrangler.jsonc vars: "AI_PROVIDER": "anthropic"
```

Example, OpenRouter with per-user keys:

```sh
npx wrangler secret put AI_KEY_SECRET     # random, 32+ chars (already set if you used scripts/setup.mjs)
# vars: "AI_PROVIDER": "openai", "AI_BASE_URL": "https://openrouter.ai/api/v1", "AI_MODEL_CHAT": "anthropic/claude-sonnet-5-5", ...
```

Per user and per feature, **Settings → AI → Providers** overrides the provider, base URL (with presets),
model and API key, and has a **Test** button (one tiny request; shows the latency or the provider's error).
E.g. a local Ollama model for inline suggestions and Anthropic for chat. A cloud deployment cannot reach
`localhost` on your laptop; local models are for the Mac app (docs/DESKTOP.md) or a self-hosted endpoint
reachable from Cloudflare.

Usage & costs records the provider and model of each call. Workers AI cost is estimated from its price
table as before; OpenAI/Anthropic costs come from the small editable table `PROVIDER_MODEL_PRICES` in
`worker/src/ai/tokens.ts` (a model not listed there is counted in tokens and its cost shows "—"); local
endpoints cost 0. Rate limiting and the daily budget caps apply to every provider. Run the D1 migrations
(`1300_ai_providers.sql`) when updating.

## Costs

- Workers Paid: $5/month base, including generous Workers, Durable Objects and D1 usage.
- Compile container (1 vCPU / 3 GiB): billed only while awake; it sleeps after the idle timeout
  (Settings → Compiler). Each wake costs a fraction of a cent and light use stays mostly inside the
  included allowance.
- Workers AI: pay per use, roughly 3–8¢ per hour of active AI use (Settings → Usage & costs). With
  another AI provider you pay that provider instead (see "AI providers").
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

The compile Durable Object keeps running the previous version while its container is awake: changes to
compiling take effect once the container has slept (the idle timeout in Settings → Compiler, default 5
minutes, after the last compile). Until then the editor simply compiles as before.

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
