# Changelog

All notable changes to Cloudleaf. Versions follow [Semantic Versioning](https://semver.org); the Mac app
and the server share one version number.

## [Unreleased]

### Added
- Instant PDF on open: the last successful PDF is shown straight away from storage. If the project has not
  changed since (same sources and compile options), no compile runs and the compile container is not started;
  otherwise the old PDF stays visible while it recompiles. "Recompile" always runs TeX, and "Recompile from
  scratch" discards the saved build.

## [0.2.0] — 2026-12-06

### Added
- AI providers: besides Workers AI (still the default), any OpenAI-compatible API (OpenAI, OpenRouter,
  Groq, Mistral, local Ollama / LM Studio) and Anthropic, chosen per feature (autocomplete, chat, commands);
  per-user API keys encrypted (AES-256-GCM); "Test" button; usage and cost per provider and model.
  In the Mac app a local model (Ollama, LM Studio) works offline.
- Self-hosting with Docker Compose (`selfhost/`, docs/SELF_HOSTING.md): the same Worker in workerd with
  on-disk D1/R2/Durable Objects, a private compile service, password login; no Cloudflare account needed.

## [0.1.0] — 2026-12-06

First public release.

### Server (Cloudflare)
- Overleaf CE editor ported to Workers + Durable Objects + D1 + R2: file tree, source and visual editor,
  comments, track changes, chat, real-time collaboration (socket.io + ShareJS OT per project Durable Object).
- History: versions, diffs, labels, restore of files and whole projects.
- Compiling with TeX Live 2025 in an on-demand Cloudflare container (incremental, SyncTeX, PDFs in R2),
  idle timeout configurable.
- AI assistant on Workers AI: inline completions, chat, commands, error fixing, usage and cost view.
- GitHub sync per project; encrypted (AES-256-GCM) backups to GitHub with an offline decryptor.
- Folders, search across projects, templates, archive/trash, settings, dark/light theme.
- Sign-in with Cloudflare Access or the built-in password login; setup script for new deployments.
- Folder/cloud sync API (`/api/cloudleaf/sync/*`) for the Mac app.

### Mac app
- Local-first editor: the same Worker runs locally under workerd (bundled; no Node or source checkout
  needed), offline editing and compiling.
- Native TeX Live 2025 installer (identical packages to the compile image), Docker and cloud engines.
- Hardened local server: a per-launch token keeps other local programs out; shell escape off by default with a
  per-project opt-in in Settings; files arriving through sync are quarantine-flagged for Gatekeeper.
- Two-way sync with a Cloudleaf deployment and/or a plain folder (cloud drives), conflict copies,
  deletion guard, Finder integration for `.tex` files, menu-bar status.
- First-run wizard: your own server URL, a folder, or local only (no built-in server address).
- Developer ID signed, notarized, hardened runtime; automatic updates via GitHub Releases.
