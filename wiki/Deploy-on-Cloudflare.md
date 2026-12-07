# Deploy on Cloudflare

Cloudleaf runs entirely in your own Cloudflare account: one Worker with Durable Objects, a D1 database, an R2
bucket, Workers AI, and one compile container that starts on demand. There are no servers, databases or VMs to
run. Full guide: [docs/SETUP.md](https://github.com/agadin/cloudleaf/blob/main/docs/SETUP.md).

## Requirements

- A Cloudflare account on the **Workers Paid** plan ($5/month). Durable Objects with SQLite storage and
  Containers are not available on the Free plan.
- A domain on that account (recommended), or your `workers.dev` subdomain.
- Node.js 20+ and npm; `corepack` (ships with Node) for the frontend's Yarn.
- Docker, running, the first time you deploy: Wrangler builds the compile image from
  [compiler/Dockerfile](https://github.com/agadin/cloudleaf/blob/main/compiler/Dockerfile).
- The upstream Overleaf Extended CE sources, needed to build the compile image:
  `git clone https://github.com/yu-i-i/overleaf-cep upstream/overleaf-cep`.

## Quick start

```sh
git clone https://github.com/agadin/cloudleaf && cd cloudleaf
git clone https://github.com/yu-i-i/overleaf-cep upstream/overleaf-cep
npm ci
(cd frontend && corepack enable && yarn install && yarn build)   # builds frontend/dist
npx wrangler login
node scripts/setup.mjs          # interactive
```

Other ways to run the setup script:

```sh
node scripts/setup.mjs --dry-run       # print every command, change nothing
node scripts/setup.mjs --yes --domain latex.example.com --auth password --deploy
node scripts/setup.mjs --help          # all options
```

What the script does (each step is idempotent, so re-running it is safe):

1. Checks your Wrangler login and picks the account (`--account-id` if you have several).
2. Creates the D1 database and R2 bucket (named after `--name`, default `cloudleaf`), or reuses them.
3. Writes `wrangler.jsonc` from [wrangler.example.jsonc](https://github.com/agadin/cloudleaf/blob/main/wrangler.example.jsonc)
   with your account id, database id, domain, auth mode and origin. This file is gitignored: it is your own
   deployment config, so keep a private copy. An existing `wrangler.jsonc` is only replaced with `--force`.
4. Generates `SIGNING_KEY`, `GITHUB_TOKEN_KEY`, `BACKUP_KEY_WRAP` and `AI_KEY_SECRET` and stores them with
   `wrangler secret put` (never printed or written to disk). Existing secrets are kept. In password mode it
   also sets a one-time `SETUP_TOKEN` and prints it.
5. Applies the D1 migrations.
6. With `--deploy` (or "y" at the prompt) runs `wrangler deploy`; otherwise it prints the remaining steps.

The first deploy builds and pushes the compile image (a few GB), which takes a while. Later deploys reuse it
unless `compiler/` changes.

## Choose how people sign in

Pass `--auth access` (default) or `--auth password`. See [Sign-in and sharing](Sign-in-and-sharing).

- **Access**: the script prints the Zero Trust dashboard steps. Paste the team domain and the application's
  AUD tag when asked. Until both are set, the Worker refuses every request.
- **Password**: after deploying, open `https://<your-domain>/setup-admin`, enter the setup token printed by the
  script, and create the administrator.

## Custom domain

- `--domain latex.example.com` sets a custom-domain route (`routes` with `custom_domain: true`). The domain is
  attached on deploy; the zone must be in the same Cloudflare account.
- Without a custom domain, pass `--workers-dev <your-subdomain>`. The app then lives at
  `https://<name>.<subdomain>.workers.dev`.

## Costs

| | |
|---|---|
| Workers Paid plan | $5/month base, includes generous Workers, Durable Objects and D1 usage |
| Compile container (1 vCPU / 3 GiB) | billed only while awake; sleeps after the idle timeout (Settings → Compiler) |
| Workers AI | pay per use, roughly 3-8 cents per hour of active AI use (Settings → Usage & costs shows it) |
| D1, R2, Durable Object storage | cents for personal use |

With another AI provider you pay that provider instead of Workers AI. See
[AI assistant and providers](AI-assistant-and-providers).

## Updating

Read [CHANGELOG.md](https://github.com/agadin/cloudleaf/blob/main/CHANGELOG.md) first, then:

```sh
git pull
npm ci && (cd frontend && yarn install && yarn build)
npx wrangler d1 migrations apply <name> --remote
npx wrangler deploy
```

New configuration keys appear in `wrangler.example.jsonc`. Copy them into your `wrangler.jsonc`, or re-run
`node scripts/setup.mjs --force`, which re-renders it from the template and keeps your resources and secrets
(check the Access vars afterwards).

The compile Durable Object keeps running the previous version while its container is awake: changes to
compiling take effect once the container has slept (the idle timeout in Settings → Compiler, default 5
minutes, after the last compile). Until then the editor simply compiles as before.

If your deployment opted in to the Microsoft core fonts, keep `"image_vars": { "INCLUDE_MS_FONTS": "1" }` in
your own `wrangler.jsonc`, or the next deploy switches back to Liberation. See
[Compiling and fonts](Compiling-and-fonts).

## Related

- [Configuration reference](Configuration-reference) for every variable and secret.
- [Troubleshooting and FAQ](Troubleshooting-and-FAQ).
- [Development and contributing](Development-and-contributing) for `wrangler dev`.
