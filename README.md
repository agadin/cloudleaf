# Cloudleaf

**A self-hosted LaTeX editor for Cloudflare or any Docker host — plus a local-first Mac app.**
Cloudleaf is a port of the [Overleaf Community Edition](https://github.com/overleaf/overleaf) editor
(via the [Overleaf Extended CE](https://github.com/yu-i-i/overleaf-cep) fork) to Cloudflare Workers,
Durable Objects, D1 and R2, with a single on-demand compile container. Deploy it to your own
Cloudflare account (no servers, databases or VMs to run), or run the same code on any Docker host.

**Documentation:** [the Cloudleaf wiki](https://github.com/agadin/cloudleaf/wiki).

![The Cloudleaf editor: LaTeX source on the left, the compiled PDF on the right](docs/images/editor.png)

## Features

- **The Overleaf editor you know** — source + visual editor, file tree, outline, symbol palette,
  spell check, word count, SyncTeX (click PDF ↔ source), comments and track changes, project chat.
- **Real-time collaboration** — one Durable Object per project runs the operational-transform engine;
  co-authors edit together live, with full **history** (versions, diffs, labels, restore).
- **Sharing** — invite collaborators by link as Viewer, Reviewer or Editor; change roles, remove people or transfer ownership, effective live
- **Compiling** — TeX Live 2025 (full scheme) in a Cloudflare container that starts on demand and
  sleeps when idle; incremental compiles, PDFs kept in R2. Free metric-compatible fonts (Liberation) stand in
  for Arial/Times New Roman/Courier New; the Microsoft core fonts are optional (EULA, see
  [docs/LICENSING.md](docs/LICENSING.md)).
- **AI assistant** — inline completions, chat about your document, commands ("fix this error",
  "shorten this paragraph"), with a usage/cost view. Runs on Cloudflare Workers AI by default (no
  third-party keys), or on any OpenAI-compatible API (OpenAI, OpenRouter, Groq, Mistral, or **local models**
  via Ollama / LM Studio) or Anthropic, chosen per feature in Settings → AI; keys are stored encrypted.
- **GitHub sync** — push a project to a GitHub repository with a fine-grained personal access token
  (stored encrypted).
- **Encrypted backups** — all projects backed up to GitHub as AES-256-GCM `.clbak` archives; recover them
  even without Cloudleaf (`tools/clbak-decrypt.mjs`).
- **Organise** — folders, search across all projects (titles, files and text), templates, archive/trash.
- **Sign-in** — Cloudflare Access (Zero Trust) or Cloudleaf's built-in password login.
- **Mac app** — the same editor running against a **local** Cloudleaf server: works offline, compiles
  with a native TeX Live 2025, syncs two-way with your Cloudleaf deployment and/or a plain folder
  (Google Drive, OneDrive, Dropbox, iCloud…), opens `.tex` files from Finder.

![The dashboard: folders, search and all projects](docs/images/dashboard.png)

## Quick start (your own deployment)

You need a Cloudflare account with **Workers Paid** ($5/month; Containers and Durable Objects require it),
Node.js 20+ and Docker (to build the compile image once).

```sh
git clone https://github.com/agadin/cloudleaf && cd cloudleaf
git clone https://github.com/yu-i-i/overleaf-cep upstream/overleaf-cep
git -C upstream/overleaf-cep checkout 282bc7c565acfa3647e46e988d026491aaf9d9bf
npm ci
(cd frontend && corepack enable && yarn install && yarn build)
node scripts/setup.mjs          # creates D1/R2, secrets and your private wrangler config, then deploys
```

**Full guide: [docs/SETUP.md](docs/SETUP.md)** — custom domain, choosing Cloudflare Access or password
login ([docs/AUTH.md](docs/AUTH.md)), inviting co-authors, local development, updating.

## Self-host anywhere (Docker, no Cloudflare)

The same Cloudleaf (editor, real-time collaboration, history, TeX Live 2025 compiles, sharing, password
login) runs with Docker Compose on your own server, NAS or VPS. The Worker runs in
[workerd](https://github.com/cloudflare/workerd), Cloudflare's open-source runtime, and keeps its data on a
local volume.

```sh
git clone https://github.com/agadin/cloudleaf && cd cloudleaf
git clone https://github.com/yu-i-i/overleaf-cep upstream/overleaf-cep
git -C upstream/overleaf-cep checkout 282bc7c565acfa3647e46e988d026491aaf9d9bf
cp selfhost/.env.example selfhost/.env   # PUBLIC_URL, SETUP_TOKEN, COMPILE_TOKEN
docker compose -f selfhost/docker-compose.yml up -d --build
```

Then open `/setup-admin`. HTTPS proxy, backups, upgrades and sizing: [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md).
For the AI assistant, choose a provider (an OpenAI-compatible API, a local Ollama, or Anthropic).

## Mac app

![Cloudleaf for macOS](docs/images/desktop-app.png)

Download the latest **`Cloudleaf_<version>_aarch64.dmg`** from
[Releases](https://github.com/agadin/cloudleaf/releases) (Apple silicon, macOS 12+; signed and
notarized, updates itself). On first launch choose where to sync: your Cloudleaf server (enter its
address and sign in once), a folder, or *only on this Mac*. TeX Live 2025 is installed from
Settings → Compiler (≈ 1.75 GB download; Microsoft core fonts optional there). Details: [docs/DESKTOP.md](docs/DESKTOP.md).

## Costs

For one person or a small group, typically **$5–6 per month**:

| | |
|---|---|
| Workers Paid plan | $5/month base, includes generous Workers/Durable Objects/D1 usage |
| Compile container (1 vCPU / 3 GiB) | billed only while awake; sleeps after the idle timeout (Settings → Compiler); ≈ 0.3¢ per wake, mostly within the included allowance |
| Workers AI | pay per use, ≈ 3–8¢ per hour of active AI use (Settings → Usage & costs shows it) |
| D1 + R2 | cents |

The Mac app is free and compiles locally.

## Architecture

| Piece | Where |
|---|---|
| Overleaf React frontend (vendored, patched — `frontend/PATCHES.md`) | `frontend/` → static assets |
| Worker (Hono): auth, API, HTML pages | `worker/src/{api,auth,pages,index.ts}` |
| Live editing (socket.io 0.9 + ShareJS OT), one Durable Object per project | `worker/src/project-do` |
| History (history-v1 chunks, diffs, labels, restore) | `worker/src/history` |
| Compile: CompilerDO → container (TeX Live 2025, clsi) | `worker/src/compiler`, `compiler/` |
| AI (Workers AI, OpenAI-compatible, Anthropic) | `worker/src/ai`, `frontend/cloudleaf-modules/ai` |
| GitHub sync · encrypted backups | `worker/src/gitsync` · `worker/src/backup`, `tools/clbak-decrypt.mjs` |
| Folder/cloud sync API for the Mac app | `worker/src/sync` |
| Mac app (Tauri 2 + workerd + Rust sync engine + native TeX Live) | `desktop/` |

## Development

```sh
npx tsc -p .
for c in worker/test/*/vitest.config.mts; do npx vitest run -c $c; done
(cd desktop && cargo test --workspace)
```

Local server: see [docs/SETUP.md](docs/SETUP.md) (`wrangler dev` with a local D1/R2). Browser end-to-end
scenarios: `tests/e2e/README.md`. Releasing the Mac app: [docs/RELEASING.md](docs/RELEASING.md).
Changes: [CHANGELOG.md](CHANGELOG.md).

## License

Cloudleaf is free software under the **GNU Affero General Public License v3.0** ([LICENSE](LICENSE)),
inherited from Overleaf. If you run a modified version for others, the AGPL requires you to offer them
its source (Settings → About links to it). Third-party components: [NOTICE](NOTICE) and
[THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

Cloudleaf is based on Overleaf Community Edition and Overleaf Extended CE. It is an independent project,
**not affiliated with or endorsed by Overleaf or Digital Science**. "Overleaf" is a trademark of its owner.
