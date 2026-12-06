# Cloudleaf for macOS (desktop app)

A native app (Tauri 2) that makes Cloudleaf **local-first**: the editor runs against a local copy
of the Cloudleaf server, compiles with a local TeX Live, and keeps everything in sync with the cloud and/or a
plain folder.

```
            your Cloudleaf deployment (https://…)
                        ▲   /api/cloudleaf/sync/*   (peer sync, cloud wins conflicts)
                        │   login cookie (Access or password) from the Keychain
 ┌──────────── Cloudleaf.app ─────────────────────────────────────────────────┐
 │  editor window ──► local Cloudleaf server  http://127.0.0.1:8797           │
 │                    (the SAME Worker bundle run by the bundled workerd — no  │
 │                     Node at runtime; D1 + R2 + Durable Objects on disk)    │
 │                        │ CompilerDO → compile runner 127.0.0.1:8796 (token) │
 │                        ▼                                                   │
 │                    native TeX Live 2025 │ Docker image │ cloud (manual)    │
 │                        ▲  /api/cloudleaf/sync/*  (folder mirror)           │
 │                        ▼                                                   │
 │  <sync folder>/<project name>/…  plain files (Google Drive/OneDrive/iCloud) │
 │  menu-bar status · settings · AI proxy (127.0.0.1:8798 → cloud)            │
 └────────────────────────────────────────────────────────────────────────────┘
```

* You edit in the app's window, which shows a **local** Cloudleaf server — it works offline and is fast.
* Projects are kept in step with the **cloud** (the website) if you choose so: website edits appear on the Mac
  within seconds and vice versa; offline edits are synced when you are back online.
* Optionally every project is also mirrored as a **plain folder** (two-way): edit `.tex` files in VS Code, drop
  images in Finder. Put the folder inside Google Drive / OneDrive / Dropbox / iCloud Drive and those clients
  back it up (Cloudleaf itself never talks to Google, Microsoft or Apple).
* PDFs are compiled **on the Mac** with an app-managed TeX Live 2025 that is identical to the compile container
  (same packages and revisions, same latexmk configuration; free metric-compatible fonts (Liberation) for Arial/Times New Roman/Courier New, Microsoft core fonts optional under their EULA) — no cloud compile needed.

## Install

Download `Cloudleaf_<version>_aarch64.dmg` from the project's GitHub Releases, open it and drag
**Cloudleaf** to Applications. The app is Developer ID signed and notarized; it checks for updates at
launch (and *Cloudleaf → Check for Updates…*).

| | |
|---|---|
| macOS 12+, Apple silicon | built and tested on macOS 26 |
| ~5 GB free disk | for the native TeX Live 2025 (first-run download ≈ 1.75 GB, shown before it starts) |
| Docker Desktop (optional) | alternative compile engine (the production compile image) |
| Ghostscript / Pygments (optional, e.g. Homebrew) | `.eps` figures (epstopdf) and `minted` — natively they are found on `/opt/homebrew/bin` / `/usr/local/bin` |

The app contains everything else: the local server (`Contents/MacOS/workerd` + `Contents/Resources/server-kit`:
prebuilt Worker bundle and workerd config, frontend assets, database migrations — see
[RELEASING.md](RELEASING.md)). No Node.js, npm or source checkout is needed.

## Build from source

Needs Rust + Xcode command line tools, Node.js, `npm ci` in the repo root and in `desktop/`, and the built
frontend (`cd frontend && yarn build`).

```sh
cd desktop
npm test                    # cargo test
npm run build               # → target/release/bundle/macos/Cloudleaf.app (ad-hoc signed, runs from your checkout)
scripts/release.sh          # signed + notarized .dmg with the built-in server kit (docs/RELEASING.md)
```

A plain `npm run build` / `cargo run` app has no server kit: it prepares the local server from the
checkout it was built from (needs Node; Settings → General → source checkout). Missing prerequisites are
shown in the start window with *Retry*, *Settings* and *Show Log*.

## First run

1. **“Where should Cloudleaf keep your projects in sync?”** — the first-run wizard (Settings window):
   * **Your Cloudleaf server** — enter the address of your deployment (e.g. `https://cloudleaf.example.com`;
     there is no built-in default) — and/or
   * **a folder**: presets for every `~/Library/CloudStorage/*` provider found (Google Drive `My Drive/Cloudleaf`,
     OneDrive, Dropbox, Box), **iCloud Drive** (`~/Library/Mobile Documents/com~apple~CloudDocs/Cloudleaf`),
     `~/Documents/Cloudleaf`, or *Choose…*;
   * neither (**only on this Mac**: the local server runs as `me@cloudleaf.local`).
   Everything can be changed later in Settings; folder sync can be turned off per project.
2. With a server chosen, a **“Sign in to Cloudleaf”** window shows that server's normal login (Cloudflare
   Access or Cloudleaf's password login). The app reads the cookies the server set from the webview's cookie
   store, checks them against `/api/cloudleaf/sync/session` (which may name the authenticating cookies in
   `authCookies`), stores the resulting `Cookie` value in the **macOS Keychain** (generic password “Cloudleaf
   cloud login”, account = server host) and closes the window. Your account email becomes the owner of the
   local server.
3. The local server starts (≈ 1–3 s) and the editor opens.
   Cloud projects are downloaded (same project ids).
4. **TeX Live**: Settings → Compiler shows *Install TeX Live 2025 (≈ 1.75 GB download, ≈ 5 GB on disk)* with
   progress. Until it is installed, *Auto* uses Docker if it is running, otherwise compiling explains what to do.

When the login expires, cloud sync pauses, the menu-bar icon shows **!**, you get a notification
(“Sign in again”), and *Sign In Again…* repeats step 2. Local editing, compiling and the folder mirror keep working.

## Everyday use

* **Menu bar** (leaf icon): status line (up to date / syncing / offline / sign-in needed / deletions waiting /
  conflicts), local server, cloud and folder status with last sync time, *Open Cloudleaf*, *Open Sync Folder*,
  *Sync Now*, *Pause Sync*, *Sign In…*, *Settings…*, *Quit*. Title mark: `⇅` syncing, `!` attention, `‖` paused.
* **Window**: standard Mac menus and shortcuts (⌘C/⌘V/⌘Z, ⌘R reload, ⌘[ / ⌘] back/forward, ⌘⇧P all projects,
  ⌘⇧O open sync folder, ⌘⌥S sync now, ⌘, settings, ⌘W hides the window — Cloudleaf keeps running in the menu
  bar — ⌘Q quits and stops the local server and the compile runner). Links to other sites open in your default
  browser; downloads go to ~/Downloads; window size/position are remembered.
* **Settings**: sync targets (cloud on/off + URL, folder + presets), owner email, compiler engine + TeX Live
  install, per-project cloud/folder toggles and linked folders, “mirror all”, deletion approvals, conflicts,
  activity log, open at login, source checkout.

### Opening `.tex` files from Finder

Cloudleaf registers as an editor (rank *Alternate* — it never steals the default) for `.tex .ltx .bib .cls .sty
.bbx .cbx .dtx .ins .bst`. Double-click/`open -a Cloudleaf file.tex`, drag onto the Dock icon, or several files at
once — works while the app is running and on a cold start (files are queued until the local server is up).

* **File inside a synced project folder** → that project opens with the file selected
  (`/project/<id>?doc=<docId>`). If the file is brand new, the app syncs first.
* **Any other file** → *“Import its folder as a new project”* (default; project name = folder name, main
  document = the file) / *“Import just this file”* / *Cancel*; then *“Keep editing in place (sync this folder)”*
  — the folder becomes a **linked folder** of the new project (two-way, same rules as the sync folder; *Stop
  syncing this folder* in Settings → Projects) — or *“Make a copy”* (the original is never touched). Folders
  over 5000 files are refused.
* **Make Cloudleaf the default** for `.tex`: Finder → select a `.tex` file → *Get Info* (⌘I) → *Open with:* →
  **Cloudleaf** → **Change All…**.

### Sync targets

Each project syncs to the **targets** chosen globally (Settings), with a per-project override (cloud on/off,
folder on/off, or a linked folder). Targets implemented:

| Target | Notes |
|---|---|
| Cloudleaf Cloud | `/api/cloudleaf/sync/*` on the website; cloud wins conflicts; offline queue |
| Folder | one root (`<root>/<project name>/`, CloudStorage/iCloud presets) plus per-project linked folders |
| None | local only |
| GitHub | not a sync target of the app: use the editor's **GitHub** panel (the local server runs the same git-sync; the PAT is stored encrypted in the local D1, like on the website). Extension point: a new target implements the engine's `Replica` trait (`desktop/sync-engine/src/engine.rs`: snapshot / read / write / delete / mkdir / rmdir / rename + cursor) and is paired with the local server in `orchestrator.rs`. |


## How sync works

Two independent pairs per project, both driven by the same engine (`desktop/sync-engine`):

| pair | side A (wins conflicts) | side B |
|---|---|---|
| cloud sync | cloud server | local server |
| folder mirror | local server | `<sync folder>/<project name>/` |

* **Change detection is cheap.** `GET /api/cloudleaf/sync/projects` (one D1 query, never wakes a Durable
  Object) returns a cursor per project = tree version + doc-edit counter. The app polls the local server every
  3 s and the cloud every 4 s, plus a file watcher (FSEvents, 1.5 s debounce) on the sync folder. A project is
  synced only when a cursor moved or its folder changed. Typical latency measured: website edit → file on
  disk ≈ 2–3 s; file saved in an editor → website ≈ 2 s.
* **Three-way merge with a base.** For every path the app stores the content hash (git blob SHA-1) each side
  had after the last successful sync (`~/Library/Application Support/Cloudleaf/sync/`). A side *changed* if
  its hash differs from its own base. Then: one side changed → copy it over; nothing changed → nothing;
  both changed to the same content → nothing; both changed differently → **conflict**.
* **Text docs are updated through the project's Durable Object as an OT edit** (`PUT …/doc/:id?baseHash=`),
  so anyone with the editor open sees the change live; the server applies it only if the doc still has the
  expected hash (otherwise 409 and the app re-plans). New/changed binaries are uploaded by bytes (or, between
  two Cloudleaf servers, created from an already-stored blob by hash, without re-transferring).
* **Renames/moves** are detected (by entity id on servers, by identical content on disk) and replayed as
  renames, so docs keep their identity/history. Renaming a project renames its folder.
* **New projects** created on either side appear on the other with the same project id. Project name,
  compiler and main document are synced too.
* **Line endings**: files on disk may use CRLF; docs store LF. Equivalent content is never a conflict.

### Conflicts

If the same file changed on both sides since the last sync, **A's version stays in place** and **B's version
is kept next to it as `name (conflict YYYY-MM-DD HHMM).ext`** — e.g. `main (conflict 2026-12-05 1430).tex`.
The copy then syncs everywhere like a normal new file (so it is also visible on the website). Nothing is
silently dropped. Resolve by merging what you need and deleting the copy. Conflicts are listed in Settings and
announced with a notification.

### Deletions

* A deletion propagates only if the other side still has exactly the base version (an edit always beats a
  deletion: the edited file is restored/re-created).
* **Deletion guard**: if one pass would delete more than 20 files, or more than 30 % of a project's files (and
  at least 3), those deletions are **held** (everything else keeps syncing), the menu-bar icon shows `!`, you
  get a notification, and Settings shows the files with an **Allow deletions** button (one approval covers
  the folder → local → cloud cascade for 2 minutes). This protects against e.g. a cloud-drive client
  evicting files.
* Deleted files go to the **macOS Trash** (plain unlink only where a volume has no Trash).
* Deleting a whole project is **not** propagated: delete projects on the website. A project deleted only
  locally comes back at the next sync; a project deleted in the cloud is unlinked and kept locally. A project
  folder you delete or move away is never treated as “delete everything” — the app reports “folder is missing”
  (and finds a folder you merely renamed via its `.cloudleaf-project` marker file).

### First sync into a non-empty folder

Merges: files that exist on both sides with the same content are adopted, files only in the folder are
uploaded, different content becomes a conflict copy. Nothing is wiped.

### Never synced (folder mirror)

* macOS/editor/cloud-drive junk: `.DS_Store`, `._*`, `Icon\r`, `~$*`, `.~lock*`, `.#*`, `*~`, `*.swp/.swo`,
  `*.tmp`, `*.crdownload`, `*.part`, `*.icloud`, `desktop.ini`, `Thumbs.db`, `__MACOSX`, and every dot-file
  or dot-folder (`.git`, `.vscode`, `.tmp.drivedownload`, OneDrive's `.849C…`) **except `.latexmkrc`**.
* LaTeX build outputs: `.aux .log .toc .lof .lot .out .synctex(.gz) .fdb_latexmk .fls .bbl .blg .bcf .run.xml
  .nav .snm .vrb .xdv .dvi .idx .ilg .ind .glo .gls .glg .ist .nlo .nls .pdfsync .brf .loa .thm`, `_minted*/`,
  `svg-inkscape/`, and `X.pdf` **only when `X.tex` exists next to it** (figure PDFs do sync).
* Symlinks are skipped (never followed). Writes use temp-file + rename; editors' atomic saves are handled.
* Cloud ⇄ local sync ignores nothing.


## Compiling

The local server's `CompilerDO` is the production one (same `CompilerCore`: sync state, incremental
compiles, PDFs in R2). Only its “container” differs: it talks the container's clsi HTTP API to the app's
**compile runner** — a small Rust HTTP server (`desktop/sync-engine/src/compile.rs`) on `127.0.0.1:8796` that
requires a random per-launch token (`x-cloudleaf-compile-token`). No Node and no clsi process at runtime:
latexmk/TeX are started per compile and exit.

| Engine (Settings → Compiler) | What runs |
|---|---|
| **Auto** (default) | native TeX Live 2025 if installed, else Docker if Docker Desktop is running. **Never the cloud.** |
| Native TeX Live 2025 | the app-managed TeX Live below |
| Docker | the production compile image (`docker run --platform linux/amd64`, started on demand, stopped when idle/quit) |
| Cloud (manual only) | syncs the project to the cloud first, compiles there, downloads the outputs. Needs internet + sign-in. |

Native compiles mirror clsi exactly: `latexmk -cd -jobname=output -auxdir=D -outdir=D -synctex=1
-interaction=batchmode -time {-halt-on-error|-f} [flags] {-pdf|-pdfdvi|-xelatex|-lualatex} D/main.tex`, the image's
system latexmkrc (incl. `xdvipdfmx -z 6`), 240 s timeout (whole process group killed on timeout/stop),
`.Rtex/.Rmd/.Rnw/.md` roots mapped to `.tex`, draft mode, incremental sync state, binary resources cached by
hash, the last 2 builds kept, SyncTeX both directions and word count (texcount) from the same TeX Live.

> **Shell escape is off by default.** Native compiles pass `-no-shell-escape` (TeX Live's restricted list
> still applies), so a document's `\write18` cannot run commands. Packages that need it (`minted`, `svg`,
> `gnuplottex`, ...) can be enabled **per project** in Settings → Projects → *Shell escape*; the app asks for
> confirmation, because that project's `\write18` then runs as **your macOS user** with your file
> permissions, not inside a container. The setting lives in `compile-settings.json` in the app's data folder and
> can only be changed there (never by a project's files, collaborators or a compile request). The cloud
> compile container keeps shell escape enabled, as in Overleaf.

### TeX Live 2025 (native engine)

* Location: `~/Library/Application Support/Cloudleaf/texlive-2025` (≈ 4.8 GB: texmf-dist 4.0 GB, universal
  binaries 0.5 GB, formats/caches 0.2 GB, fonts 16 MB). Download ≈ 1.75 GB, shown before it starts.
* Source: the frozen **tlnet-final** of TeX Live 2025
  (`https://ftp.math.utah.edu/pub/tex/historic/systems/texlive/2025/tlnet-final`). The package database is pinned
  by SHA-256; every package archive (the image's 4760 packages + their `universal-darwin` binaries) is verified
  against its SHA-512 from that database. All package revisions equal the compile image's.
* Resumable (HTTP Range on partial files, per-package completion list — quitting mid-install and pressing
  *Resume* continues), 8 parallel downloads, archives deleted after extraction.
* Fonts: URW base35 and **Liberation 2.1.5** (free, metric-compatible with Arial, Times New Roman and Courier
  New; a `fontspec.cfg` maps those names to Liberation). The **Microsoft core fonts are optional**: Settings →
  Compiler → *Microsoft core fonts* (unticked “I accept the EULA” checkbox, <https://corefonts.sourceforge.net/eula.htm>)
  downloads Microsoft's 11 installers (pinned SHA-256, unpacked in Rust) and removes the aliases; *Remove*
  goes back to Liberation (CLI: `cloudleaf-texlive ms-fonts --accept-eula|--remove|--status`). Installs made by
  older versions without asking are flagged once (keep = accept, or remove). Fonts live in
  `texlive-2025/fonts` and are visible to TeX via `OSFONTDIR` — **nothing is installed into ~/Library/Fonts**.
* Configuration copied from the image: `texmf.cnf`, `fmtutil.cnf`, `updmap.cfg`, hyphenation files, latexmkrc.
  `fmtutil-sys --all`, `updmap-sys` and the luaotfload cache are generated natively.
* Compiles run with a clean environment (`HOME`, `TEXMFHOME/VAR/CONFIG` inside the install), so your own
  `~/.latexmkrc` / `~/texmf` are not used — same as the cloud.
* Dev builds can populate it from the local compile image instead of downloading the trees
  (`cloudleaf-texlive install --image <image>`).

### Parity: native vs compile container

Same project compiled by the local server with the **native** engine and the **Docker** engine (production
image `cloudflare-dev/compilerdo:ff35efc7`). Times are end-to-end compile requests (container times exclude
image start; the container ran under Rosetta/amd64).

| | 12-page report (pdflatex) — container | native | 218-page report (xelatex, fontspec Arial) — container | native |
|---|---|---|---|---|
| Status | success | success | success | success |
| Pages | 12 | 12 | 218 | 218 |
| Fonts (`pdffonts`: name/type/encoding) | 8 | identical | 16 | identical |
| Text (`pdftotext -layout` diff) | — | 0 lines differ | — | 1 line: `kg∙cm` vs `kg·cm` |
| SyncTeX | yes | yes | yes | yes |
| PDF size | 2,746,503 B | 2,744,351 B | 71,477,607 B | 71,436,567 B |
| Time | 4.2 s (compile 2.6 s) | 2.4 s (2.3 s) | 19.3 s (18.6 s) | 14.7 s (14.1 s) |

Smaller tests (fork run): pdflatex with `\write18`, latex→dvipdf, lualatex + Arial: identical text and fonts.
**Known difference — xelatex system fonts:** the macOS `xetex` binary finds fonts through CoreText, not
fontconfig, and it is signed with the hardened runtime, so `\setmainfont{Arial}` resolves to macOS's own Arial
(`/System/Library/Fonts/Supplemental`) instead of the bundled Arial (Liberation Sans, or the optional MS core font). The parity measurements above were made with the MS core fonts installed.
The 218-page report differs by one glyph mapping in extracted text; page count, layout and font list are
identical. xelatex can also see fonts you installed in `~/Library/Fonts`, which the cloud cannot (a document
may then compile locally but not in the cloud). pdflatex/lualatex are unaffected (luaotfload is restricted to the
bundled fonts).

## Memory

Measured on the release app (Apple silicon, macOS 26): `ps -o rss` summed every 100 ms over the app, all its
descendants (workerd, runner children, TeX) and the app's WebKit processes (WebContent, GPU, Networking —
identified as WebKit processes that appeared after launch). Peak of the run, in MB.

| Component | idle (project list) | editing (project open) | compile peak, 12-page pdflatex | compile peak, 218-page xelatex |
|---|---|---|---|---|
| App (Rust: UI, sync, runner) | 102 | 100 | 105 | 107 |
| workerd (local server) | 135 | 140 | 140 | 153 |
| WebKit WebContent (editor) | 179 | 353 | 291 | 89 ¹ |
| WebKit GPU + Networking | 92 | 89 | 78 | 52 |
| TeX (latexmk/perl + engine / xdvipdfmx) | — | — | 74 | 877 |
| watchdog shell | 3 | 3 | 3 | 3 |
| **Total (peak)** | **511** | **686** | **691** | **1280** |

¹ macOS compressed the idle editor's memory while xdvipdfmx ran.

* RSS counts shared system-framework pages once per process; the *physical footprint* (what Activity Monitor
  shows as Memory) while editing was 433 MB (app 26, workerd 88, WebContent 281, GPU 24, Networking 14).
* Before the optimisations the editing state was 847 MB (and `wrangler dev` alone ≈ 650 MB). Done: workerd run
  directly (no Node/wrangler), V8 flags `--optimize-for-size --max-semi-space-size=1 --max-old-space-size=192`,
  the start page served from 127.0.0.1 so the main window keeps one WebContent process, no periodic `docker`
  CLI processes (socket ping; image lookup cached), compile outputs streamed from disk with Range support (the
  runner never holds a PDF in memory), TeX passes sequential and no resident TeX process.
* **The 218-page target is not met.** `xdvipdfmx` alone peaks at 836–857 MB on that document: it embeds 4962×3508
  RGBA PNGs (≈ 70–98 MB raw each) and holds image data while writing. Same toolchain and options as the
  container (which needs the same memory inside the Docker VM). Measured alternatives: `-z 0` lowers it to
  572 MB but produces a 1.08 GB PDF (not parity); `-C 0x40`/`0x20` don't help. The remaining budget is the
  editor page itself (WebContent ≈ 290–350 MB while a project is open), which is the web frontend.
* Docker Desktop's VM (optional engine) is not counted.

## Offline

Works offline: opening and editing every project, file tree operations, uploads, history, folder mirror, and
**compiling** (native TeX Live or Docker), and AI features set to a **local model** (below). Needs internet: cloud
sync (queued — edits are merged when back online), the *Cloud* compile engine, **AI on Workers AI** (it exists
only in the cloud: the local server forwards `/api/cloudleaf/ai/*` to the app's loopback AI proxy, which calls
the cloud with your stored login; offline you get “AI needs an internet connection”) or on a cloud API
(OpenAI, Anthropic, …), GitHub push/pull and backups.

## AI providers and local models

By default the app's AI features use Workers AI through your cloud deployment (above). In **Settings → AI →
Providers** you can instead pick, per feature (inline suggestions, chat, commands), an OpenAI-compatible API
or Anthropic. The local server then calls that provider **directly** from your Mac — no cloud round trip, and
with a local model it works offline. Settings and API keys made in the app are stored in the app's local
database (keys encrypted with a per-install secret); the cloud deployment has its own settings.

Inline suggestions with [Ollama](https://ollama.com):

1. Install Ollama and pull a small code model, e.g. `ollama pull qwen2.5-coder:7b` (or `qwen2.5-coder:1.5b`
   on 8 GB Macs). Ollama serves an OpenAI-compatible API on `http://localhost:11434/v1`.
2. Settings → AI → Providers → *Inline suggestions*: Provider **OpenAI-compatible**, Presets → **Ollama
   (local)**, Model `qwen2.5-coder:7b`, no API key. Click **Test**, then **Save**.
3. Keep *Chat* and *Commands* on the default (Workers AI via the cloud) or point them at Anthropic/OpenAI
   with your own key, or at a larger local model.

LM Studio works the same way (start its server; preset **LM Studio (local)**, `http://localhost:1234/v1`,
model = the identifier LM Studio shows). llama.cpp's `llama-server` serves `http://localhost:8080/v1`.
Local endpoints are recorded in Usage & costs with cost 0. Reasoning ("thinking") models are slow for
inline suggestions; prefer a small non-reasoning code model there.

## Security notes

* The local server, compile runner, AI proxy and start page bind to **127.0.0.1 only**. The local server runs in
  dev-login mode as your email, and its entry (`desktop/local-server/entry.ts`) rejects any `Host` other than
  `127.0.0.1/localhost:<port>` (DNS-rebinding guard); only signed, expiring `/internal/blob/` URLs are also
  accepted as `host.docker.internal:<port>` (Docker engine). CSRF tokens are enforced as on the real server.
* The compile runner requires a random per-launch token known only to the app and the local server; the AI
  proxy requires a per-install secret.
* The login cookie lives only in the Keychain and in memory; it is never logged or written to files, process
  arguments or the local server.
* **IPC** (Tauri commands) is enabled only for the bundled Settings page (capability `local-ui`). The editor
  (http://127.0.0.1:8797), the start page (http://127.0.0.1:8800, talks to the app over a token-protected
  loopback endpoint) and the sign-in page are remote content with **no** IPC access. Every window gets a tiny
  init script that records any IPC call the ACL denies in `logs/ui.log` (it grants nothing); a normal run
  produces no entries.
* Folder access is confined to the sync folder and linked folders: every path is validated (no `..`, absolute
  paths, NUL), joined under the project folder, and symlinks are never followed.
* Compiles run as your user, without shell escape unless you enable it for a project (see *Compiling*).
* Local data: `~/Library/Application Support/Cloudleaf/` — `config.json`, `state/` (local D1/R2/DO), `server/`
  (bundle, generated config, `.dev.vars`, `secrets.json`, `workerd.capnp`, mode 0600), `sync/` (sync bases),
  `compiles/`, `texlive-2025/`, `logs/` (`server.log`, `ui.log`).

## Limits

* Apple silicon only (the bundled workerd is arm64).
* Development builds without a server kit run the local server from a checkout (needs Node + the repo to
  *prepare* it; uncommitted changes run too).
* Content sync is per file: simultaneous edits of the same doc on the website and on the Mac (both online) are
  merged by the OT engine only within one server; across servers they produce a conflict copy.
* Synced: files, folders, docs, project name/compiler/main document. **Not** synced: comments/track changes,
  chat, history (each server keeps its own), sharing, dashboard tags, git-sync and backup settings.
* One folder root plus per-project linked folders; a linked folder belongs to exactly one project.
* macOS file names are case-insensitive: two cloud files differing only in case can't both exist in a folder
  (the second is reported, not looped). Files > 50 MB are not uploaded. Non-UTF-8 file names are skipped.
* xelatex font lookup differs slightly from the container (see *Parity*). `.eps` and `minted` need Ghostscript /
  Pygments from Homebrew natively.
* Memory: see the table above — the 218-page xelatex compile exceeds 500 MB because of `xdvipdfmx`.
* Trashed cloud projects are not downloaded unless already synced.

## API (server side, `worker/src/sync/routes.ts`)

All under `/api/cloudleaf/sync/` behind the normal Access auth + CSRF (`X-Csrf-Token` for writes):

| | |
|---|---|
| `GET session` | `{apiVersion, user, csrfToken}` |
| `GET projects` | `{projects:[{id,name,access,canWrite,archived,trashed,lastUpdated,cursor}]}` — D1 only |
| `POST projects {name, id?, compiler?}` | create an empty project (same id across replicas) |
| `GET project/:id/manifest` | `{name, canWrite, cursor, rootFolderId, compiler, rootDocPath, entries:[{id,type,path,hash,size,version}]}` |
| `GET project/:id/doc/:docId` | text + `X-Cloudleaf-Hash` / `X-Cloudleaf-Version` |
| `GET project/:id/file/:fileId` | bytes |
| `PUT project/:id/doc/:docId?baseHash=` | OT-safe doc update via ProjectDO (`origin {kind:'folder-sync'}`), 409 if stale |
| `POST project/:id/upload?path=&baseHash=[&hash=]` | create/replace at path (mkdir -p), 409 if exists/stale; `hash=` + empty body = from a stored blob (412 `need_bytes` otherwise; never for text names) |
| `POST project/:id/folder {path}` · `move {id, path}` · `delete {id, baseHash?}` | tree ops (delete refuses non-empty folders) |
| `POST project/:id/settings {name?, compiler?, rootDocPath?}` | project metadata |

Change cursor: D1 table `sync_doc_cursor` (migration `0900_folder_sync.sql`), bumped by ProjectDO when docs
change (leading edge ≤ 1 write / 5 s per project, plus the debounced search-index flush).


## Development & tests

```sh
cd desktop
cargo test --workspace                 # merge table, ignore rules, scenarios, runner parsers, TeX Live installer, keychain
npx vitest run -c worker/test/sync/vitest.config.mts   # (repo root) server API
# local server + compile runner without the GUI (same code as the app):
cargo run -p cloudleaf-sync -- serve --repo .. --data /tmp/cl --port 8807 --ai-port 8808 --email you@example.com [--engine auto|native|docker|cloud]
cargo run -p cloudleaf-sync -- run --local http://127.0.0.1:8807 --cloud http://127.0.0.1:8806 --state /tmp/cl/sync --mirror-root /tmp/cl/root --once
cargo run -p cloudleaf-sync --bin cloudleaf-texlive -- status|env|install [--image IMG]|packages P…|fonts --data /tmp/cl
cargo run -p cloudleaf-sync -- serve --kit target/release-artifacts/server-kit --data /tmp/cl --port 8807 --ai-port 8808 --email you@example.com   # packaged server kit, no Node
# debug builds only (release builds ignore these): separate profile / open windows at launch / use an unpacked kit
CLOUDLEAF_DATA_DIR=/tmp/cl-profile CLOUDLEAF_TEST_OPEN=settings,signin CLOUDLEAF_SERVER_KIT=/path/to/server-kit target/debug/cloudleaf-desktop
```

Server kit (`desktop/scripts/build-server-kit.mjs`, packaged app): the steps below run once at build time
with fixed-width placeholders for the data directory, the kit directory, secrets, ports and the per-launch
compile token; at start the app substitutes them in the binary workerd config (paths left-padded with `/`,
values right-padded with spaces that `entry.ts` trims), copies a migrated seed database on first start and
applies newer migrations with the system `sqlite3` (recorded in `d1_migrations` like wrangler does).

Local server preparation from a checkout (`desktop/local-server/`): `gen-config.mjs` writes a wrangler config for the local
entry (no containers; `LOCAL_COMPILE_URL`), `wrangler d1 migrations apply --local`, then `prepare.mjs` bundles the
Worker (`wrangler deploy --dry-run`), lets Miniflare assemble the workerd config once, captures it
(`workerd.capnp`) and exits; the app then runs `workerd serve --binary` with that config. A watchdog in the
server's process group stops workerd if the app dies.
