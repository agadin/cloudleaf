# Mac app

Cloudleaf for macOS (Tauri 2) is local-first: the editor runs against a local copy of the Cloudleaf server on
your Mac, compiles with a local TeX Live 2025, and keeps your projects in sync with your Cloudleaf server and/or a
plain folder. Full guide: [docs/DESKTOP.md](https://github.com/agadin/cloudleaf/blob/main/docs/DESKTOP.md).

![Cloudleaf for macOS](https://github.com/agadin/cloudleaf/blob/main/docs/images/desktop-app.png?raw=true)

## Install

Download the latest `Cloudleaf_<version>_aarch64.dmg` from
[Releases](https://github.com/agadin/cloudleaf/releases), open it and drag **Cloudleaf** to Applications. The app
is Developer ID signed and notarized.

| | |
|---|---|
| macOS 12+, Apple silicon only | the bundled server runtime is arm64 |
| About 5 GB free disk | for the native TeX Live 2025 (download about 1.75 GB) |
| Docker Desktop (optional) | alternative compile engine using the production compile image |
| Ghostscript / Pygments (optional, e.g. Homebrew) | `.eps` figures and `minted` in native compiles |

Everything else is inside the app: no Node.js, npm or source checkout is needed.

## First run

1. **"Where should Cloudleaf keep your projects in sync?"** Choose one or both of:
   - **Your Cloudleaf server**: enter the address of your deployment, e.g. `https://cloudleaf.example.com`.
     There is no built-in default server.
   - **A folder**: presets for Google Drive, OneDrive, Dropbox, Box (found under `~/Library/CloudStorage`),
     iCloud Drive, `~/Documents/Cloudleaf`, or *Choose…*.

   Or neither: **only on this Mac**. Everything can be changed later in Settings.
2. With a server chosen, a **Sign in to Cloudleaf** window shows that server's normal login (Cloudflare Access or
   password). The login cookie is stored in the macOS Keychain. Your account email becomes the owner of the local
   server.
3. The local server starts (about 1-3 s), the editor opens, and cloud projects are downloaded.
4. Install TeX Live (below).

When the login expires, cloud sync pauses, the menu-bar icon shows **!**, and *Sign In Again…* repeats step 2.
Local editing, compiling and the folder mirror keep working.

## Sync targets

Each project syncs to the targets chosen in Settings, with a per-project override.

| Target | Notes |
|---|---|
| Cloudleaf server (cloud) | Your Cloudflare or self-hosted deployment. Website edits appear on the Mac within seconds and vice versa; offline edits are queued. The server wins conflicts. |
| Folder | Every project mirrored two-way as plain files under `<folder>/<project name>/`. Put the folder in Google Drive, OneDrive, Dropbox or iCloud Drive and those clients back it up; Cloudleaf itself never talks to Google, Microsoft or Apple. Projects can also have their own linked folder. |
| None | Local only. |

GitHub is not a sync target of the app: use the editor's GitHub panel, which works the same as on the website
([GitHub sync and encrypted backups](GitHub-sync-and-encrypted-backups)).

What to know about sync:

- **Conflicts**: if a file changed on both sides, one version stays in place and the other is kept next to it as
  `name (conflict YYYY-MM-DD HHMM).ext`. Nothing is silently dropped.
- **Deletion guard**: a sync pass that would delete more than 20 files, or more than 30 % of a project's files,
  is held until you click **Allow deletions** in Settings. Deleted files go to the macOS Trash.
- Deleting a whole project is not synced: delete projects on the website.
- Not synced: comments and track changes, chat, history, sharing, dashboard tags, GitHub sync and backup settings.
- LaTeX build outputs (`.aux`, `.log`, …) and dot-files (except `.latexmkrc`) are never mirrored to the folder.
  Files over 50 MB are not uploaded.

## Install TeX Live 2025

Settings → Compiler → *Install TeX Live 2025* (about 1.75 GB download, about 5 GB on disk), with progress. The
install is resumable and every package is verified against the frozen TeX Live 2025 archive; package revisions
equal the compile image's. It goes to `~/Library/Application Support/Cloudleaf/texlive-2025`.

The Microsoft core fonts are optional: Settings → Compiler → *Microsoft core fonts*, with an unticked "I accept
the EULA" checkbox. Without them, Arial, Times New Roman and Courier New use Liberation. See
[Compiling and fonts](Compiling-and-fonts).

Compile engines (Settings → Compiler):

| Engine | What runs |
|---|---|
| **Auto** (default) | Native TeX Live if installed, else Docker if Docker Desktop is running. Never the cloud. |
| Native TeX Live 2025 | The app-managed TeX Live |
| Docker | The production compile image, started on demand, stopped when idle or on quit |
| Cloud (manual only) | Syncs the project to your server, compiles there, downloads the outputs |

## Opening `.tex` files from Finder

Cloudleaf registers as an editor (without taking over the default) for `.tex .ltx .bib .cls .sty .bbx .cbx .dtx
.ins .bst`. Open files with Finder's *Open With*, `open -a Cloudleaf file.tex`, or by dragging them onto the Dock
icon (several at once works too, also while the app is still starting).

- A file inside a synced project folder opens that project with the file selected.
- Any other file: *Import its folder as a new project* (default), *Import just this file*, or *Cancel*; then
  *Keep editing in place (sync this folder)* to make the folder a linked folder, or *Make a copy*. Folders with
  more than 5000 files are refused.
- To make Cloudleaf the default for `.tex`: Finder → select a `.tex` file → *Get Info* → *Open with:* →
  **Cloudleaf** → **Change All…**.

## Shell escape (per project)

Native compiles run **without shell escape** (`-no-shell-escape`), so a document's `\write18` cannot run commands.
Packages that need it (`minted`, `svg`, `gnuplottex`, …) can be enabled **per project** in Settings → Projects →
*Shell escape*. The app asks for confirmation, because that project's commands then run as your macOS user with
your file permissions, not in a container. The setting can only be changed there, never by a project's files,
collaborators or a compile request.

## Offline use

Works offline: opening and editing every project, file tree operations, uploads, history, the folder mirror,
compiling (native or Docker), and AI features set to a local model.

Needs internet: cloud sync (edits are queued and merged when back online), the *Cloud* compile engine, AI on
Workers AI or a cloud API, GitHub push and backups.

For local AI models (Ollama, LM Studio) see [AI assistant and providers](AI-assistant-and-providers).

## Everyday use

- **Menu bar** (leaf icon): sync status, *Open Cloudleaf*, *Open Sync Folder*, *Sync Now*, *Pause Sync*,
  *Sign In…*, *Settings…*, *Quit*.
- Closing the window (⌘W) keeps Cloudleaf running in the menu bar; ⌘Q quits and stops the local server.

## Updates

The app checks for updates at launch and from *Cloudleaf → Check for Updates…* (also Settings → General). It
verifies the update's signature, replaces the app and restarts. The app and the server share one version
number ([CHANGELOG.md](https://github.com/agadin/cloudleaf/blob/main/CHANGELOG.md)).

## Data location

`~/Library/Application Support/Cloudleaf/` holds the local server's data, sync state, compiles, TeX Live and logs
(`logs/server.log`, `logs/ui.log`). The local server, compile runner and AI proxy listen on 127.0.0.1 only.
