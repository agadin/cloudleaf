# Cloudleaf

Cloudleaf is a self-hosted LaTeX editor: the [Overleaf Community Edition](https://github.com/overleaf/overleaf)
editor (via the [Overleaf Extended CE](https://github.com/yu-i-i/overleaf-cep) fork) ported to Cloudflare
Workers, Durable Objects, D1 and R2, with a single on-demand compile container. The same code also runs on any
Docker host, and a local-first Mac app runs it on your own computer.

![The Cloudleaf editor: LaTeX source on the left, the compiled PDF on the right](https://github.com/agadin/cloudleaf/blob/main/docs/images/editor.png?raw=true)

Cloudleaf is an independent project, not affiliated with or endorsed by Overleaf or Digital Science.

## Three ways to run it

| | [Cloudflare](Deploy-on-Cloudflare) | [Docker self-host](Self-hosting-with-Docker) | [Mac app](Mac-app) |
|---|---|---|---|
| **Cost** | Workers Paid plan ($5/month) plus usage; typically $5-6/month for one person or a small group | Your own server, NAS or VPS; no Cloudflare account | Free; compiles locally |
| **What you manage** | Nothing to run: one Worker, D1, R2, Workers AI and an on-demand compile container in your Cloudflare account | Two Docker Compose services (web + compiler), a reverse proxy with HTTPS, volume backups, upgrades | The app; TeX Live 2025 is installed from Settings |
| **Collaboration** | Real-time co-editing, comments, track changes, chat, sharing | Same as Cloudflare | Single user locally; syncs with a Cloudleaf server where your co-authors work |
| **Offline** | No: needs your Cloudflare deployment | No: needs your server | Yes: editing, history, compiling, AI with a local model |
| **AI options** | Workers AI (default, no third-party key), OpenAI-compatible APIs, Anthropic | OpenAI-compatible APIs (including a local Ollama reachable from the server), Anthropic; off by default | Workers AI through your Cloudflare deployment, or direct OpenAI-compatible / Anthropic / local Ollama or LM Studio |
| **Sign-in** | Cloudflare Access or built-in password login | Password login (default) or Cloudflare Access via a Tunnel | Your server's login, once; local server needs none |

## Features

- **The Overleaf editor**: source and visual editor, file tree, outline, symbol palette, spell check, word count,
  SyncTeX (click PDF to source and back), comments and track changes, project chat.
- **Real-time collaboration** with full history: versions, diffs, labels, restore.
- **Sharing** by invite link as Viewer, Reviewer or Editor; change roles, remove people, transfer ownership.
- **Compiling** with TeX Live 2025 (full scheme), incremental compiles, free Liberation fonts in place of
  Arial / Times New Roman / Courier New.
- **AI assistant**: inline completions, chat about your document, commands, "Fix with AI" on compile errors, and a
  usage and cost view. Provider chosen per feature.
- **GitHub sync** of a project with a fine-grained personal access token, and **encrypted backups** of all
  projects to GitHub that can be decrypted without Cloudleaf.
- **Organise**: folders, search across all projects, templates, archive and trash.
- **Mac app**: offline editing, native TeX Live 2025, two-way sync with your server and/or a folder in Google
  Drive, OneDrive, Dropbox or iCloud Drive, opens `.tex` files from Finder.

## Pages

- [Deploy on Cloudflare](Deploy-on-Cloudflare)
- [Self-hosting with Docker](Self-hosting-with-Docker)
- [Mac app](Mac-app)
- [AI assistant and providers](AI-assistant-and-providers)
- [Sign-in and sharing](Sign-in-and-sharing)
- [Compiling and fonts](Compiling-and-fonts)
- [GitHub sync and encrypted backups](GitHub-sync-and-encrypted-backups)
- [Configuration reference](Configuration-reference)
- [Troubleshooting and FAQ](Troubleshooting-and-FAQ)
- [Development and contributing](Development-and-contributing)

## Detailed documentation in the repository

| Document | Topic |
|---|---|
| [docs/SETUP.md](https://github.com/agadin/cloudleaf/blob/main/docs/SETUP.md) | Cloudflare deployment, AI providers, updating, local development |
| [docs/SELF_HOSTING.md](https://github.com/agadin/cloudleaf/blob/main/docs/SELF_HOSTING.md) | Docker Compose deployment |
| [docs/AUTH.md](https://github.com/agadin/cloudleaf/blob/main/docs/AUTH.md) | Sign-in modes, users, sharing, sessions |
| [docs/DESKTOP.md](https://github.com/agadin/cloudleaf/blob/main/docs/DESKTOP.md) | The Mac app |
| [docs/LICENSING.md](https://github.com/agadin/cloudleaf/blob/main/docs/LICENSING.md) | AGPL-3.0, third-party licences, fonts, trademarks |
| [docs/RELEASING.md](https://github.com/agadin/cloudleaf/blob/main/docs/RELEASING.md) | Building and releasing the Mac app |
| [CHANGELOG.md](https://github.com/agadin/cloudleaf/blob/main/CHANGELOG.md) | Changes per version |
