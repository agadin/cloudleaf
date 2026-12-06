# Self-hosting Cloudleaf with Docker (no Cloudflare)

Cloudleaf normally runs on Cloudflare ([SETUP.md](SETUP.md)). It can also run on your own Linux server,
NAS or VPS with Docker, without a Cloudflare account, with the same features: the editor, real-time
collaboration, history, compiling with TeX Live 2025, sharing and invites, and password login.

It is the same Worker code that runs on Cloudflare. Here it runs in [workerd](https://github.com/cloudflare/workerd),
Cloudflare's open-source Workers runtime, which stores everything on disk. The Mac app's local server
works the same way.

```
 browser ──HTTPS──► reverse proxy (Caddy / nginx / Traefik / Cloudflare Tunnel)
                        │  http://127.0.0.1:8080
                        ▼
  ┌─ cloudleaf (selfhost/Dockerfile) ──────────────────────────┐      ┌─ compiler (compiler/Dockerfile) ─┐
  │ workerd: the Cloudleaf Worker + Durable Objects            │ HTTP │ TeX Live 2025 (full) + clsi      │
  │   ProjectDO (live editing, history), CompilerDO, GitSyncDO,├─────►│ nginx :8080, shared-secret check │
  │   BackupDO; D1 → SQLite, R2 → files, all under /data       │◄─────┤ fetches images etc. from signed  │
  │ volume cloudleaf-data:/data                                │      │ /internal/blob/ URLs             │
  └────────────────────────────────────────────────────────────┘      └─ internal network, no internet ──┘
```

## Requirements

| | |
|---|---|
| OS | Linux with Docker Engine 24+ and the Compose plugin (`docker compose`). Docker Desktop on macOS/Windows works for trying it out. |
| CPU | x86_64 recommended. The web container runs natively on arm64 too. The compile image is x86_64 only, so on arm64 hosts (Raspberry Pi, Ampere, Apple silicon) it runs emulated and compiles are several times slower. |
| RAM | 4 GB minimum, 8 GB comfortable. Idle, the web container uses about 100 MB and the compile container about 200 MB. A compile needs roughly 0.5-3 GB, depending on the document. Building the images needs about 8 GB (the frontend build alone uses up to 6 GB). |
| Disk | About 12 GB for the images (the compile image is about 8 GB) and 5 GB for build caches, plus your data. Projects are small: a few MB each, more with many images or PDFs. |
| Network | A domain name and HTTPS in front (see below). For a trial, `http://localhost:8080` works without any of this. |

## Quick start

```sh
git clone https://github.com/agadin/cloudleaf && cd cloudleaf
# sources of the compile service (Overleaf clsi), pinned like the rest of the project
git clone https://github.com/yu-i-i/overleaf-cep upstream/overleaf-cep
git -C upstream/overleaf-cep checkout 282bc7c565acfa3647e46e988d026491aaf9d9bf

cp selfhost/.env.example selfhost/.env
# edit selfhost/.env: PUBLIC_URL, SETUP_TOKEN (openssl rand -hex 24), COMPILE_TOKEN (openssl rand -hex 32)
docker compose -f selfhost/docker-compose.yml up -d --build
docker compose -f selfhost/docker-compose.yml logs -f cloudleaf     # wait for "Listening on"
```

The first build takes a while: about 10-20 minutes for the web image (frontend build) and 20-40 minutes for
the compile image (it downloads a 4 GB TeX Live image). Later builds reuse the cache.

Then open `<PUBLIC_URL>/setup-admin`, enter the `SETUP_TOKEN` and create the administrator. That page
closes for good once an administrator exists, so you can remove `SETUP_TOKEN` from `.env` afterwards. Invite
other people from Settings → Account → Users (Cloudleaf sends no email: you copy the invite link). Details:
[AUTH.md](AUTH.md).

The stack has two services:

- **cloudleaf** serves the web app, the API and the realtime websocket. It listens on port 8080 and keeps
  all data in the named volume `cloudleaf-data` (`/data`). On start it applies any new database migrations,
  then runs workerd.
- **compiler** is the compile container: the same image as on Cloudflare, built from `compiler/Dockerfile`
  **without the Microsoft core fonts**. Arial, Times New Roman and Courier New fall back to the
  metric-compatible Liberation fonts. It runs on an internal Docker network with no internet access and no
  published port, and it only accepts requests that carry `COMPILE_TOKEN`.

## Configuration (`selfhost/.env`)

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_URL` | required | The address people open, as an origin with no path (Cloudleaf can't run under a sub-path). Links, cookies and the websocket origin check all use it. |
| `SETUP_TOKEN` | | One-time secret for `/setup-admin`, at least 16 characters. |
| `COMPILE_TOKEN` | required | Shared secret between the two containers, at least 32 characters of `A-Za-z0-9_-`. |
| `AUTH_MODE` | `password` | `password` uses the built-in login. `access` uses Cloudflare Access in front, for example through a Cloudflare Tunnel; it also needs `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`. |
| `BIND_ADDRESS`, `HTTP_PORT` | `127.0.0.1`, `8080` | Where the web container is published on the host. |
| `TRUST_PROXY` | `1` in `.env.example`, `0` if unset | Take the client IP for the login rate limits from `X-Forwarded-For` / `X-Real-IP`. See "Security notes". |
| `INSECURE_HTTP_COOKIES` | `0` | `1` drops the `Secure` cookie flag when `PUBLIC_URL` is `http://`. Only for a trusted LAN. |
| `SIGNING_KEY`, `GITHUB_TOKEN_KEY`, `BACKUP_KEY_WRAP`, `AI_KEY_SECRET` | generated | Long-lived keys. If unset, they are generated on first start and stored in `/data/secrets.json` (mode 0600). Never change the last three afterwards: stored GitHub tokens, backup keys and users' AI keys depend on them. |
| `AI_PROVIDER`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL_COMPLETE`, `AI_MODEL_CHAT`, `AI_MODEL_COMMANDS`, `AI_KEY_SECRET`, `AI_ALLOW_CUSTOM_ENDPOINTS` | `none` | The AI assistant (see below). |
| `SOURCE_URL` | the Cloudleaf repository | AGPL §13 source link. If you run modified code for others, point it at your source. |
| `COMPILER_IDLE_MS`, `TEMPLATES_ADMIN_ID`, `AI_DAILY_*` | | Same meaning as on Cloudflare (`wrangler.example.jsonc`, `worker/src/contracts.ts`). |

Every value can be at most 320 bytes long. Restart the `cloudleaf` service after changing `.env`
(`docker compose -f selfhost/docker-compose.yml up -d`).

### AI assistant

Workers AI exists only on Cloudflare, so the assistant is off by default (`AI_PROVIDER=none`): inline
completions stay empty and chat and commands say AI is turned off (Settings → AI), and everything else works.
Users can still add their own provider and key in Settings → AI.
To turn it on, set `AI_PROVIDER` to a provider the server supports (for example an OpenAI-compatible API,
including a local Ollama or vLLM through `AI_BASE_URL`), plus its key and model names, then restart. The
variables are passed to the Worker unchanged.

## HTTPS with a reverse proxy

By default the web container is only reachable from the host itself (`127.0.0.1:8080`). Put a TLS
proxy in front of it. The proxy must pass websockets (`/socket.io/`), allow uploads up to about 100 MB, and
allow long requests: a compile can take a few minutes.

**Caddy** (gets and renews Let's Encrypt certificates automatically; websockets work out of the box):

```caddyfile
latex.example.com {
	reverse_proxy 127.0.0.1:8080
	request_body {
		max_size 128MB
	}
}
```

**nginx:**

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name latex.example.com;
    ssl_certificate     /etc/letsencrypt/live/latex.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/latex.example.com/privkey.pem;

    client_max_body_size 128m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 900s;
        proxy_send_timeout 900s;
        proxy_buffering off;
    }
}
# in the http {} block:
map $http_upgrade $connection_upgrade { default upgrade; '' close; }
```

If the proxy runs in Docker itself (for example Caddy or Traefik in the same compose project), point it at
`cloudleaf:8080` on a shared network rather than publishing the port.

**Cloudflare Tunnel** (`cloudflared`) also works: route the hostname to `http://localhost:8080`. You
can then also use Cloudflare Access (`AUTH_MODE=access`).

**Plain HTTP on a LAN** (no domain, for example `http://nas.local:8080`): set `BIND_ADDRESS=0.0.0.0`,
`TRUST_PROXY=0` and `INSECURE_HTTP_COOKIES=1`. Without the last one, browsers refuse the login cookie
over HTTP. Passwords and sessions then cross the network unencrypted, so only do this on a network you
trust.

## Backups

Everything lives in the `cloudleaf-data` volume: the database (users, projects, file trees), files and
compiled PDFs, the Durable Objects (document contents, history, chat) and `secrets.json`. The SQLite files
are written continuously, so stop the web container for a consistent copy:

```sh
docker compose -f selfhost/docker-compose.yml stop cloudleaf
docker run --rm -v cloudleaf_cloudleaf-data:/data -v "$PWD":/backup debian:bookworm-slim \
  tar czf /backup/cloudleaf-$(date +%F).tar.gz -C /data .
docker compose -f selfhost/docker-compose.yml start cloudleaf
```

The stop takes seconds; people in the editor reconnect automatically. To restore, stop the stack,
empty the volume and extract the archive into it the same way (`tar xzf … -C /data`), then start the
stack again.

The volume name is `<compose project>_cloudleaf-data`. The project is `cloudleaf` unless you renamed it
(`docker volume ls`).

You can also use Cloudleaf's own **encrypted backups** (Settings → Backups). They push AES-256-GCM
archives of all projects to a GitHub repository on a schedule, and `tools/clbak-decrypt.mjs` can recover
them without Cloudleaf. Scheduled backups and GitHub sync run from Durable Object alarms, which workerd
stores in the volume and fires itself: no cron job needed.

Keep a copy of `selfhost/.env`, and of `/data/secrets.json` if you didn't set the keys in `.env`.
Backups made with Settings → Backups also need their recovery key.

## Upgrading

```sh
git pull
git -C upstream/overleaf-cep fetch && git -C upstream/overleaf-cep checkout <commit from NOTICE>   # only if it changed
docker compose -f selfhost/docker-compose.yml up -d --build
```

Database migrations are applied automatically when the `cloudleaf` container starts. This is idempotent:
each migration runs once, inside a transaction, and is recorded in `d1_migrations`. Read
`CHANGELOG.md` first and back up the volume before upgrading. To go back to an older version, restore the
backup you took before the upgrade: migrations are not reversible.

## Resource sizing

| Users | Host |
|---|---|
| 1-5 people, occasional compiles | 2 vCPU, 4 GB RAM |
| 5-20 people, frequent compiles | 4 vCPU, 8 GB RAM |
| more, or big documents (hundreds of pages, TikZ, minted) | 4+ vCPU, 16 GB RAM; consider `mem_limit` on the compiler |

Each LaTeX run is single-threaded, so more cores help when several people compile at once. The web
container is light: one workerd process holds all projects' live editing sessions.

## What differs from the Cloudflare deployment

| Cloudflare feature | Self-hosted behaviour |
|---|---|
| Workers AI binding (`AI`) | Not available. Set a server-wide provider with `AI_PROVIDER` (openai for any OpenAI-compatible API incl. a local Ollama, or anthropic), and/or let users add their own keys in Settings → AI (needs `AI_KEY_SECRET`). With neither, AI features stay off and say so. |
| Containers (CompilerDO's `ctx.container`, outbound interception, sleep when idle) | The compile container is a normal, always-running compose service. CompilerDO talks to it over HTTP with `COMPILE_TOKEN`. Images and other binary files are fetched from the web container's signed `/internal/blob/` URLs on the internal network. The idle timeout in Settings → Compiler has no effect, and the container prices shown there don't apply. |
| Cloudflare Access (`cf-access-jwt-assertion`) | `AUTH_MODE=password` by default. Access mode still works if you put Cloudflare Access in front (Tunnel). `DEV_USER_EMAIL` is always ignored. |
| `CF-Connecting-IP` (login rate limits) | Set by the server: from the trusted proxy's `X-Forwarded-For` (`TRUST_PROXY=1`) or the socket peer. Client-sent `CF-Connecting-IP`, `X-Real-IP` etc. are dropped. |
| Cron triggers | None are used. Scheduled GitHub sync and backups use Durable Object alarms, which workerd persists in `/data` and fires, also after a restart. |
| D1 Time Travel | Not available. Back up the volume. |
| AI Gateway | Off. |
| Custom domain / routes / TLS | Your reverse proxy. |
| Workers logs / observability | `docker compose logs`. |
| CPU time limits | None. |

## Security notes

- **Shell escape is on** in the compile container (minted, gnuplottex and similar packages need it), as
  on Cloudflare. A document can run commands in the compile container and read other projects' compile
  directories there. Cloudleaf assumes the people you invite are trusted. The compile container has no
  internet access and no secrets beyond `COMPILE_TOKEN`, which a document could read (same user). The
  token only keeps other hosts on the network from using the compile service.
- **The port**: by default the web container is published on `127.0.0.1` only. If you publish it on the
  network (`BIND_ADDRESS=0.0.0.0`) and clients connect directly, set `TRUST_PROXY=0`. Otherwise a client
  could forge `X-Forwarded-For` and get around the per-IP login limits.
- **Miniflare's development tools** (data explorer, binding proxy, `/cdn-cgi/local/*`) are not reachable.
  The public port goes straight to the Cloudleaf Worker; Miniflare's own entry socket listens only on
  127.0.0.1 inside the container.
- **Secrets**: the workerd config with the secrets is passed to workerd on stdin and never written to disk.
  `secrets.json` in the volume is mode 0600. Never commit `selfhost/.env` (it is gitignored).
- **Microsoft core fonts**: the compose file always builds the compile image with `INCLUDE_MS_FONTS=0`.
  Their EULA forbids redistribution, so never publish an image built with them (see [LICENSING.md](LICENSING.md)).
  If you accept the EULA for your own private server, you can override the build argument in a
  `docker-compose.override.yml`.

## Troubleshooting

- **`cannot start: …`** in the logs of `cloudleaf`: a setting is missing or invalid (`PUBLIC_URL`,
  `COMPILE_TOKEN`, …). The message says which.
- **Login works, but I'm sent back to the login page**: the browser dropped the `Secure` cookie. Use HTTPS,
  or `INSECURE_HTTP_COOKIES=1` on a trusted LAN.
- **The editor loads but shows "disconnected"**: the proxy doesn't pass websockets (see the nginx
  `Upgrade` headers above), or `PUBLIC_URL` doesn't match the address in the browser.
- **Compiles fail with "compile server unavailable" or time out**: check
  `docker compose -f selfhost/docker-compose.yml ps` (the `compiler` service should be healthy) and that
  both containers see the same `COMPILE_TOKEN`. The compiler logs show `403` for a token mismatch.
- **Lost the setup token** before the administrator exists: set a new `SETUP_TOKEN` in `.env` and run
  `docker compose -f selfhost/docker-compose.yml up -d`.
- **Locked-out administrator**: delete the administrator's password, then use `/setup-admin` again with a
  new `SETUP_TOKEN`. Projects are kept.

  ```sh
  docker compose -f selfhost/docker-compose.yml exec cloudleaf node -e '
    const { DatabaseSync } = require("node:sqlite"); const fs = require("node:fs");
    const dir = "/data/v3/d1/miniflare-D1DatabaseObject";
    const f = fs.readdirSync(dir).find(n => n.endsWith(".sqlite") && n !== "metadata.sqlite");
    new DatabaseSync(dir + "/" + f).exec("DELETE FROM auth_credentials WHERE is_admin = 1");'
  ```

- **The Mac app** can sync with a self-hosted server like with the Cloudflare one: enter `PUBLIC_URL` as
  the server and sign in with your password ([DESKTOP.md](DESKTOP.md)).

## How it is built (for contributors)

- `selfhost/Dockerfile` builds the frontend, then runs `selfhost/scripts/build-kit.mjs`. That script
  bundles the Worker with wrangler (entry `selfhost/entry.ts`), lets Miniflare assemble the workerd
  config, and creates a migrated seed database. Every per-install value in the config is a fixed-width
  placeholder. The runtime image contains only Node (for the launcher), the workerd binary and that kit.
  This is the same method as the Mac app's server kit (`desktop/scripts/build-server-kit.mjs`).
- `selfhost/scripts/start.mjs` checks the settings, applies migrations with `node:sqlite`, fills in
  the placeholders and runs `workerd serve` with the config on stdin.
- `selfhost/entry.ts` (with `selfhost/lib.ts`) wraps the production Worker. It puts requests on
  `PUBLIC_URL`, sets the client IP, connects CompilerDO to the compile service and handles AI being
  unconfigured. The Worker itself is unchanged: the Cloudflare deployment never loads these files.
- Tests: `npx vitest run -c selfhost/test/vitest.config.mts` (adapter and launcher),
  `npx vitest run -c selfhost/test/workers/vitest.config.mts` (the entry around the real Worker in
  workerd), and `node selfhost/test/smoke.mjs --url … --setup-token … [--compile]` against a running
  stack. CI: `.github/workflows/selfhost.yml`.
