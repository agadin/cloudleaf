# Self-hosting with Docker

Cloudleaf runs with Docker Compose on your own Linux server, NAS or VPS, without a Cloudflare account: the
editor, real-time collaboration, history, TeX Live 2025 compiles, sharing and invites, and password login. It is
the same Worker code, running in [workerd](https://github.com/cloudflare/workerd) (Cloudflare's open-source
Workers runtime), with all data on a local volume. Full guide:
[docs/SELF_HOSTING.md](https://github.com/agadin/cloudleaf/blob/main/docs/SELF_HOSTING.md).

## Requirements

| | |
|---|---|
| OS | Linux with Docker Engine 24+ and the Compose plugin. Docker Desktop on macOS/Windows works for trying it out. |
| CPU | x86_64 recommended. The compile image is x86_64 only; on arm64 hosts it runs emulated and compiles are several times slower. |
| RAM | 4 GB minimum, 8 GB comfortable. Building the images needs about 8 GB. |
| Disk | About 12 GB for the images, 5 GB for build caches, plus your data. |
| Network | A domain name and HTTPS in front. For a trial, `http://localhost:8080` works without either. |

## Quick start

```sh
git clone https://github.com/agadin/cloudleaf && cd cloudleaf
git clone https://github.com/yu-i-i/overleaf-cep upstream/overleaf-cep
git -C upstream/overleaf-cep checkout 282bc7c565acfa3647e46e988d026491aaf9d9bf

cp selfhost/.env.example selfhost/.env
# edit selfhost/.env: PUBLIC_URL, SETUP_TOKEN (openssl rand -hex 24), COMPILE_TOKEN (openssl rand -hex 32)
docker compose -f selfhost/docker-compose.yml up -d --build
docker compose -f selfhost/docker-compose.yml logs -f cloudleaf     # wait for "Listening on"
```

The first build takes a while: about 10-20 minutes for the web image and 20-40 minutes for the compile image.
Then open `<PUBLIC_URL>/setup-admin`, enter the `SETUP_TOKEN` and create the administrator. That page closes for
good once an administrator exists, so you can remove `SETUP_TOKEN` from `.env` afterwards. Invite people from
Settings → Account → Users ([Sign-in and sharing](Sign-in-and-sharing)).

The stack has two services:

- **cloudleaf**: the web app, API and realtime websocket on port 8080, with all data in the named volume
  `cloudleaf-data` (`/data`). It applies new database migrations on start.
- **compiler**: the compile container, built from `compiler/Dockerfile` without the Microsoft core fonts. It runs
  on an internal Docker network with no internet access and no published port, and accepts only requests that
  carry `COMPILE_TOKEN`.

## `.env` reference

Template: [selfhost/.env.example](https://github.com/agadin/cloudleaf/blob/main/selfhost/.env.example). All
variables: [Configuration reference](Configuration-reference).

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_URL` | required | Address people open; an origin with no path (no sub-path installs). |
| `SETUP_TOKEN` | | One-time secret for `/setup-admin`, at least 16 characters. |
| `COMPILE_TOKEN` | required | Shared secret between the two containers, at least 32 characters of `A-Za-z0-9_-`. |
| `AUTH_MODE` | `password` | `password` or `access` (Cloudflare Access in front, e.g. via a Tunnel; also needs `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`). |
| `BIND_ADDRESS`, `HTTP_PORT` | `127.0.0.1`, `8080` | Where the web container is published on the host. |
| `TRUST_PROXY` | `1` in `.env.example`, `0` if unset | Take the client IP for login rate limits from `X-Forwarded-For` / `X-Real-IP`. |
| `INSECURE_HTTP_COOKIES` | `0` | `1` drops the `Secure` cookie flag for an `http://` `PUBLIC_URL`. Trusted LAN only. |
| `SIGNING_KEY`, `GITHUB_TOKEN_KEY`, `BACKUP_KEY_WRAP`, `AI_KEY_SECRET` | generated | If unset, generated on first start and stored in `/data/secrets.json`. Never change the last three afterwards. |
| `AI_PROVIDER`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL_COMPLETE`, `AI_MODEL_CHAT`, `AI_MODEL_COMMANDS`, `AI_ALLOW_CUSTOM_ENDPOINTS` | `AI_PROVIDER=none` | The AI assistant. See [AI assistant and providers](AI-assistant-and-providers). |
| `SOURCE_URL` | the Cloudleaf repository | AGPL section 13 source link. Point it at your source if you run modified code. |
| `COMPILER_IDLE_MS`, `TEMPLATES_ADMIN_ID`, `AI_DAILY_*` | | Same meaning as on Cloudflare. |

Every value can be at most 320 bytes. After changing `.env`, run
`docker compose -f selfhost/docker-compose.yml up -d`.

## HTTPS with a reverse proxy

The web container listens on `127.0.0.1:8080` by default. Put a TLS proxy in front. It must pass websockets
(`/socket.io/`), allow uploads up to about 100 MB, and allow long requests (a compile can take a few minutes).

**Caddy** (automatic Let's Encrypt certificates; websockets work out of the box):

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

Other options:

- A proxy in the same compose project (Caddy, Traefik) should point at `cloudleaf:8080` on a shared network
  instead of publishing the port.
- **Cloudflare Tunnel** (`cloudflared`): route the hostname to `http://localhost:8080`. You can then also use
  Cloudflare Access (`AUTH_MODE=access`).
- **Plain HTTP on a trusted LAN** (e.g. `http://nas.local:8080`): set `BIND_ADDRESS=0.0.0.0`, `TRUST_PROXY=0`
  and `INSECURE_HTTP_COOKIES=1`. Passwords and sessions then cross the network unencrypted.

## Backups and restore

Everything lives in the `cloudleaf-data` volume: database, files, compiled PDFs, Durable Objects (document
contents, history, chat) and `secrets.json`. Stop the web container for a consistent copy:

```sh
docker compose -f selfhost/docker-compose.yml stop cloudleaf
docker run --rm -v cloudleaf_cloudleaf-data:/data -v "$PWD":/backup debian:bookworm-slim \
  tar czf /backup/cloudleaf-$(date +%F).tar.gz -C /data .
docker compose -f selfhost/docker-compose.yml start cloudleaf
```

People in the editor reconnect automatically. To restore: stop the stack, empty the volume, extract the archive
into it the same way (`tar xzf … -C /data`), and start the stack again. The volume is named
`<compose project>_cloudleaf-data` (`cloudleaf` unless you renamed the project; check with `docker volume ls`).

Also keep a copy of `selfhost/.env`, and of `/data/secrets.json` if you did not set the keys in `.env`.
Cloudleaf's own encrypted backups to GitHub work here too and need no cron job: see
[GitHub sync and encrypted backups](GitHub-sync-and-encrypted-backups).

## Upgrading

Read [CHANGELOG.md](https://github.com/agadin/cloudleaf/blob/main/CHANGELOG.md) and back up the volume first.

```sh
git pull
git -C upstream/overleaf-cep fetch && git -C upstream/overleaf-cep checkout <commit from NOTICE>   # only if it changed
docker compose -f selfhost/docker-compose.yml up -d --build
```

Migrations are applied automatically when the `cloudleaf` container starts. They are not reversible: to go back
to an older version, restore the backup taken before the upgrade. The pinned upstream commit is listed in
[NOTICE](https://github.com/agadin/cloudleaf/blob/main/NOTICE).

## Sizing

| Users | Host |
|---|---|
| 1-5 people, occasional compiles | 2 vCPU, 4 GB RAM |
| 5-20 people, frequent compiles | 4 vCPU, 8 GB RAM |
| more, or big documents (hundreds of pages, TikZ, minted) | 4+ vCPU, 16 GB RAM; consider `mem_limit` on the compiler |

Each LaTeX run is single-threaded, so more cores help when several people compile at once.

## What differs from the Cloudflare deployment

| Cloudflare feature | Self-hosted behaviour |
|---|---|
| Workers AI | Not available. Set `AI_PROVIDER` (`openai` or `anthropic`), and/or let users add their own keys in Settings → AI. With neither, AI features are off. |
| On-demand compile container | The compiler is an always-running compose service. The idle timeout in Settings → Compiler has no effect, and the container prices shown there do not apply. |
| Cloudflare Access | Password login by default. Access still works behind a Cloudflare Tunnel. `DEV_USER_EMAIL` is always ignored. |
| Cron triggers | None used. Scheduled GitHub sync and backups use Durable Object alarms, stored in `/data`, which also fire after a restart. |
| D1 Time Travel | Not available. Back up the volume. |
| AI Gateway | Off. |
| Custom domain, routes, TLS | Your reverse proxy. |
| Logs | `docker compose logs`. |
| CPU time limits | None. |

## Security notes

- **Shell escape is on** in the compile container, as on Cloudflare: a document can run commands there. Cloudleaf
  assumes the people you invite are trusted.
- If you publish the port on the network (`BIND_ADDRESS=0.0.0.0`) and clients connect directly, set
  `TRUST_PROXY=0`, or clients could forge `X-Forwarded-For` to get around the per-IP login limits.
- Never commit `selfhost/.env` (it is gitignored).
- Never publish a compile image built with the Microsoft core fonts. See [Compiling and fonts](Compiling-and-fonts).

The Mac app can sync with a self-hosted server: enter `PUBLIC_URL` as the server and sign in with your password.
