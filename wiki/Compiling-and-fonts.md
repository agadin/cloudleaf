# Compiling and fonts

Every deployment compiles with **TeX Live 2025 (full scheme)** using Overleaf's compile service (clsi) and
latexmk. Fonts and licensing: [docs/LICENSING.md](https://github.com/agadin/cloudleaf/blob/main/docs/LICENSING.md).

## Engines

Choose the compiler per project, as in Overleaf: pdfLaTeX, XeLaTeX, LuaLaTeX, or LaTeX (DVI to PDF). latexmk runs
with SyncTeX enabled (click from PDF to source and back). Compiles are incremental, draft mode is supported, and
`.Rtex`, `.Rmd`, `.Rnw` and `.md` main files are compiled as `.tex`.

## Where compiles run

| Deployment | Compile container behaviour |
|---|---|
| **Cloudflare** | One container (1 vCPU / 3 GiB) that starts on demand and sleeps after the idle timeout (Settings → Compiler, default 5 minutes via `COMPILER_IDLE_MS`). Billed only while awake. A compile that arrives while it is asleep waits for it to start. The last PDF is stored in R2 and shown straight away when a project is opened; if nothing changed since, no compile runs at all. |
| **Docker self-host** | The `compiler` compose service, always running, on an internal network with no internet access. The idle timeout setting has no effect. |
| **Mac app** | Engine chosen in Settings → Compiler: **Auto** (native TeX Live if installed, else Docker if running; never the cloud), **Native** TeX Live 2025, **Docker** (the production compile image, started on demand), or **Cloud** (manual only: syncs to your server and compiles there). |

The Mac app's native TeX Live is identical to the compile image (same packages and revisions, same latexmk
configuration), and compiles run with a clean environment, so your own `~/.latexmkrc` or `~/texmf` are not used.
One known difference: on macOS, `xelatex` finds system fonts through CoreText, so `\setmainfont{Arial}` uses
macOS's own Arial, and it can see fonts in `~/Library/Fonts` that the cloud cannot. `.eps` figures and `minted`
need Ghostscript / Pygments (e.g. from Homebrew) for native compiles.

## Fonts: Liberation and the optional Microsoft core fonts

The Microsoft "core fonts for the Web" (Arial, Times New Roman, Courier New, Georgia, Verdana, …) come with a
Microsoft EULA that forbids shipping them as part of another product. So:

- **No public artefact contains them**: not the git tree, not any published compile image, not the Mac app.
- **Liberation 2.1.5** (SIL OFL 1.1) is always installed. It is metric-compatible with Arial, Times New Roman and
  Courier New: same widths, so the same line and page breaks. `\setmainfont{Arial}` and friends typeset in
  Liberation through an alias. Other MS fonts (Georgia, Verdana, …) fail with fontspec's normal "cannot be found"
  error.
- URW base35 is installed as well.

Opting in to the Microsoft core fonts (only if **you** accept the
[EULA](https://corefonts.sourceforge.net/eula.htm)):

| Where | How |
|---|---|
| Cloudflare | In your own `wrangler.jsonc`: `"image_vars": { "INCLUDE_MS_FONTS": "1" }` on the container, then deploy. Keep it there: if it is missing, the next deploy silently switches back to Liberation. |
| Docker | The compose file always builds with `INCLUDE_MS_FONTS=0`. For your own private server you can override the build argument in a `docker-compose.override.yml`. |
| Mac app | Settings → Compiler → *Microsoft core fonts*: tick "I accept the EULA". *Remove* goes back to Liberation. Nothing is installed into `~/Library/Fonts`. |

**Never publish an image built with `INCLUDE_MS_FONTS=1`** to any public registry.

## Shell escape

| Deployment | Shell escape |
|---|---|
| Cloudflare | **On** in the compile container (minted, gnuplottex and similar packages need it), as in Overleaf. |
| Docker self-host | **On**, as on Cloudflare. A document can run commands in the compile container and read other projects' compile directories there; the container has no internet access and no secrets beyond `COMPILE_TOKEN`. Cloudleaf assumes the people you invite are trusted. |
| Mac app | **Off by default** (`-no-shell-escape`; TeX Live's restricted list still applies). Enable it **per project** in Settings → Projects → *Shell escape*. Commands then run as your macOS user, not in a container. Only the app's Settings can change it, never a project's files, collaborators or a compile request. |

## Related

- [Mac app](Mac-app) for installing TeX Live 2025.
- [Troubleshooting and FAQ](Troubleshooting-and-FAQ) for compile errors.
