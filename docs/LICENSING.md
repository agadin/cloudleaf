# Licensing, fonts and trademarks

Short version: Cloudleaf is **AGPL-3.0** because it is a modified Overleaf. Anyone who runs it for
other people over a network must offer them the source of the version they run. Releases never
contain the Microsoft core fonts. The product is called Cloudleaf, never Overleaf.

| File | What |
|---|---|
| `LICENSE` | GNU AGPL-3.0, verbatim from `upstream/overleaf-cep/LICENSE` |
| `NOTICE` | origin, upstream copyright lines, modifications notice, trademarks, fonts |
| `THIRD_PARTY_LICENSES.md` | generated list of shipped third-party components and their licences |
| `scripts/third-party-licenses.mjs` | regenerates it (see below) |
| `scripts/brand-locales.mjs` | trademark pass over the vendored Overleaf locales |

## 1. Why AGPL-3.0

Cloudleaf contains and modifies code from Overleaf Community Edition, by way of Overleaf Extended CE
(`yu-i-i/overleaf-cep`). Both are AGPL-3.0 ("Copyright (c) Overleaf, 2014–2026", "Copyright (c)
yu-i-i, 2024–2026", plus the contributors listed in upstream `CREDITS.md`). The parts are:

* the vendored React frontend `frontend/web`, with the patches listed in `frontend/PATCHES.md`;
* Overleaf's libraries `frontend/libraries/*`, which the Worker also bundles;
* the clsi compile service in the container, with the patches in `compiler/PATCHES.md`.

The Worker, the Durable Objects, the compile agent and the macOS app are new code. They are
combined with that code and distributed with it, so the whole project is AGPL-3.0. (The root
`package.json` declares `"license": "AGPL-3.0-only"`.) `overleaf-editor-core`'s `package.json` says `"Proprietary"`, but upstream
publishes it in the AGPL-3.0 overleaf/overleaf repository, under the repository's licence. It is
treated as Overleaf code, not as a third-party dependency.

**§13 (remote network interaction).** If you run a modified Cloudleaf and other people use it over
a network, you must offer them the Corresponding Source of *your* version. The UI does this with a
"Source code" link in Settings → About and on the login page footer. That
link comes from config (`common.sourceUrl`), not from a hard-coded URL. Anyone who deploys a
fork must point it at their own fork's source. An unmodified deployment satisfies §13 by
linking to the public repository.

**§5(a) (modified files carry notices).** The changes to upstream files are listed in
`frontend/PATCHES.md` and `compiler/PATCHES.md`. `NOTICE` says which directories are new code.

## 2. Third-party components

`THIRD_PARTY_LICENSES.md` is generated, not hand-written:

```sh
node scripts/third-party-licenses.mjs                                       # npm + cargo; carries the image section over
node scripts/third-party-licenses.mjs --compiler-image cloudleaf-compiler:dev   # also re-reads a locally built image
node scripts/third-party-licenses.mjs --check                               # CI: exit 1 if out of date
```

| Artefact | Source of the list |
|---|---|
| Worker (Cloudflare, and the Mac app's local server) | closure of the root `package.json` `dependencies` in `node_modules` |
| Web frontend (`frontend/dist`) | every bare import in the bundled sources (`frontend/web/frontend`, `web/modules/*/frontend`, `cloudleaf-modules`), resolved in `frontend/node_modules`, plus their runtime dependencies; libraries copied into `dist/js/libs` (MathJax); web fonts and their licence files |
| macOS app (Rust) | `cargo metadata --filter-platform aarch64-apple-darwin`, normal dependencies only (build and dev dependencies do not ship) |
| Compile container | with `--compiler-image`: clsi's `node_modules` and the Debian packages inside the image (`dpkg-query`), and whether each Debian package kept its `copyright` file |
| TeX Live, MS fonts | fixed text |

The script classifies each licence. MIT, ISC, BSD, Apache-2.0, Zlib, 0BSD, CC0, Unicode, OFL-1.1,
BlueOak and CDLA-Permissive-2.0 are permissive. GPL-3.0, LGPL, MPL-2.0 and GPL-2.0-or-later are
copyleft licences that are compatible with AGPL-3.0. Anything else goes under "Needs review" at the
top of the file, and the script exits 2.

**Findings (2026-12-06).** 8 Worker packages, 286 frontend packages, 318 crates and 518 npm packages
in the compile image. Nothing needs review. No licence is incompatible with AGPL distribution or
with shipping inside the signed Mac app. Specifically:
* No GPL-2.0-only, SSPL, BUSL, Commons Clause, non-commercial or JSON-licence ("Good, not Evil")
  packages.
* MPL-2.0: 5 crates (`cssparser`, `cssparser-macros`, `selectors` and `dtoa-short` from Servo,
  used by Tauri's HTML handling, and `option-ext` via `dirs`), plus `dompurify`, which is MPL-2.0 OR
  Apache-2.0. MPL is file-level copyleft. It is compatible, and the sources are on crates.io and
  npm.
* `webpki-roots` (CDLA-Permissive-2.0, the Mozilla CA list as data): permissive.
* `ring` / rustls: Apache-2.0 AND ISC in the versions locked. The old OpenSSL/SSLeay licence, which
  is GPL-incompatible, is gone from these versions.
* Ghostscript (AGPL-3.0) and URW base35 (AGPL-3.0 with font exception) in the compile image are
  compatible.
* **Fixed:** the Dockerfile used to delete `/usr/share/doc/*`, which removed every
  Debian package's `copyright` file. For GPL/LGPL packages that is the licence notice required when
  the image is redistributed. The image now keeps `/usr/share/doc/<pkg>/copyright` (all 179 packages
  have one) and deletes only the rest of the docs.

## 3. TeX Live

TeX Live is a collection of thousands of packages, each under its own free licence (LPPL, GPL, LGPL,
OFL, BSD, public domain, …). TUG's guidelines admit only free software
(https://tug.org/texlive/copying.html).

* **Compile image**: built from `texlive/texlive:TL2025-historic`, which has no docs and no source
  trees. Per-package licences are recorded in `tlpkg/texlive.tlpdb`, and `LICENSE.TL` and
  `LICENSE.CTAN` stay in `/usr/local/texlive/2025/`. The source of every binary and package is the
  frozen TL2025 archive (https://ftp.math.utah.edu/pub/tex/historic/systems/texlive/2025/). A
  published image should state that location next to the image, because GPL binaries need a source
  offer. Do not publish a prebuilt image without saying where its TeX Live sources are.
* **Mac app**: the app does not contain TeX Live. On request it downloads it from that same
  archive onto the user's Mac, so the user gets it from TUG and Cloudleaf redistributes nothing.

## 4. Fonts policy (Microsoft core fonts are opt-in, never redistributed)

The "TrueType core fonts for the Web" (Arial, Times New Roman, Courier New, Georgia, Verdana,
Trebuchet MS, Comic Sans MS, Impact, Andale Mono, Webdings) come with Microsoft's EULA
(https://corefonts.sourceforge.net/eula.htm). It allows end users to install them, and to pass on
only *true and complete copies of the original installers, with the EULA, not for profit and not as
part of another product*. A container image or an app that contains the extracted `.ttf` files is
exactly "part of another product". So:

* **No public artefact contains them.** That covers the git tree, any published compile image and
  the Mac app.
* **The free substitutes are always installed.** Liberation 2.1.5 (SIL OFL 1.1, Red Hat with Google
  digitised data; reserved font name "Liberation") is metric-compatible with Arial, Times New Roman
  and Courier New: same advance widths, so the same line and page breaks. URW base35 is installed
  as before.
* **Aliases make old documents compile.** XeTeX and LuaTeX do not use fontconfig's substitution,
  so a fontconfig alias alone would not help. `compiler/rootfs/fonts/fontspec.cfg` maps fontspec's
  `Arial`, `Times New Roman` and `Courier New` to the Liberation files. It is fontspec's own cfg
  plus three `\defaultfontfeatures[<name>]{UprightFont=…,BoldFont=…,…}` blocks, and it is installed
  only while the MS fonts are absent. `\setmainfont{Arial}` then typesets in Liberation Sans. Other
  MS fonts (Georgia, Verdana, …) fail with fontspec's normal "The font … cannot be found" error. A
  fontconfig alias file (`35-cloudleaf-metric-aliases.conf`) does the same mapping for
  fontconfig-based tools such as Ghostscript.

### Compile container (`compiler/Dockerfile`)

Build argument `INCLUDE_MS_FONTS`, default **`0`**:

| | `0` (default, public) | `1` (private deployments only) |
|---|---|---|
| `msfonts` stage | `msfonts-0`: empty (BuildKit never runs the download stage) | `msfonts-1`: downloads the 11 original installers from SourceForge's corefonts mirror, pins the sha256s, extracts them with cabextract |
| `/usr/share/fonts/truetype/msttcorefonts` | absent | present |
| `fontspec.cfg` | Cloudleaf's (TEXMFLOCAL, aliases) | TeX Live's own |
| build-time check | Liberation is found, no MS fonts present, the cfg is in TEXMFLOCAL | luaotfload resolves Arial to msttcorefonts |

Any other value fails the build (`msfonts-x` not found). The image also sets `OSFONTDIR=/usr/share/fonts`
so that kpathsea finds fonts by file name, as on the Mac.

Wrangler passes container `image_vars` to `docker build` as `--build-arg` (checked in wrangler
4.171 `constructBuildCommand`). A private deployment opts in with:

```jsonc
"containers": [{ "class_name": "CompilerDO", "image": "./compiler/Dockerfile", /* … */
                 "image_vars": { "INCLUDE_MS_FONTS": "1" } }]
```

**Deployments that opted in: keep the fonts on.** Put the `image_vars` above into your own
wrangler config (the one used for `wrangler deploy` and for `wrangler dev`). If it is missing, the next deploy
silently switches you to Liberation. The public `wrangler.example.jsonc` leaves it out or sets
`"0"`. The setup script may ask, with the EULA link, before it writes `"1"`. With `"1"` the person
building the image downloads and accepts the fonts for their own use, which the EULA allows. Do not
push a `1` image to any public registry.

### Verification (2026-12-06, Apple-silicon Mac, Docker Desktop, linux/amd64 emulated)

Built both variants with the layer cache (`docker build -f compiler/Dockerfile -t cloudleaf-compiler:lic-off .`
and `--build-arg INCLUDE_MS_FONTS=1 … -t cloudleaf-compiler:lic-on`). Ran each with `--memory 3g --cpus 2`
and compiled `samples/sample-large` (xelatex, `\setmainfont{Arial}`, 218 pages) with
`compiler/scripts/drive-clsi.mjs`:

| | fonts off (`0`, Liberation) | fonts on (`1`) |
|---|---|---|
| image size (`docker image inspect`) | 2 425 451 118 B | 2 428 933 816 B (+3.5 MB) |
| status | success | success |
| pages | **218** | **218** |
| PDF size | 71 449 088 B | 71 477 607 B |
| compile time (cold container) | 19.7 s | 18.6 s |
| body fonts in the PDF (`pdffonts`) | LiberationSans, -Bold, -Italic | ArialMT, Arial-BoldMT, Arial-ItalicMT |
| missing glyph warnings | U+2011 (non-breaking hyphen) ×72, emoji ×2, as with Arial | U+2011 ×72, U+202F ×302, … (Arial lacks more) |

Page count and layout match because the metrics are the same. (Two `ArialMT` entries in the
fonts-off PDF come from figures, PDFs that embed Arial themselves.) Small test document
(`\setmainfont{Times New Roman}`, `\setsansfont{Arial}`, `\setmonofont{Courier New}`) and `\setmainfont{Georgia}`:

| | xelatex | lualatex |
|---|---|---|
| off: TNR/Arial/Courier New | ok, LiberationSerif/Sans/Mono | ok, LiberationSerif/Sans/Mono |
| off: Georgia | fails: `The font "Georgia" cannot be found` | same |
| on: TNR/Arial/Courier New | ok, TimesNewRomanPSMT/ArialMT/CourierNewPSMT | same |
| on: Georgia | ok | ok |

The Mac's native TeX Live, using the same `fontspec.cfg` from TEXMFHOME and Liberation from
OSFONTDIR, gives the same result with xelatex and lualatex: Liberation for all three names. File
names are used, not family names, because XeTeX on macOS looks up family names through CoreText
and would not see OSFONTDIR.

### macOS app (`desktop/sync-engine/src/texlive.rs`)

* `TexLive::install(source, progress)` (unchanged signature) now installs Liberation 2.1.5. It
  is pinned by sha256 to the GitHub release, which is byte-identical to Debian's `fonts-liberation2`
  in the image. It also installs URW base35 and writes the alias `fontspec.cfg` to
  `texmf-home/tex/latex/fontspec/`. It never downloads the MS fonts. The dev path that copies from a
  Docker image no longer copies `msttcorefonts` either.
* Opt-in API for the desktop UI:
  * `TexLive::ms_fonts_status() -> MsFontsStatus { installed, accepted_at, liberation_aliases, eula_url }`
    (serde camelCase).
  * `TexLive::install_ms_fonts(accepted: bool, progress) -> Result<(), String>`. With
    `accepted == false` it returns `MSFONTS_NOT_ACCEPTED` and makes no network request. With
    `true` it writes `fonts/msttcorefonts/EULA-ACCEPTED.json` (time, EULA URL), downloads and
    verifies the 11 installers, extracts the TTFs (lower-cased), removes the alias cfg and refreshes
    luaotfload's database. It is all or nothing: if it fails, nothing is left behind.
  * `TexLive::remove_ms_fonts()` deletes the fonts and the record and puts the aliases back.
  * Constants for the dialog: `MSFONTS_EULA_URL`, `MSFONTS_EULA_SUMMARY`.
* CLI: `cloudleaf-texlive ms-fonts --data DIR` prints the summary and the EULA link and exits 2.
  `--accept-eula` installs, `--remove` uninstalls, `--status` prints JSON. `cloudleaf-texlive
  fonts` reinstalls the free fonts and the aliases.
* Tests (`cargo test --workspace`):
  * `ms_fonts_are_not_installed_without_accepting_the_eula`: a local server that would serve the
    fonts is never contacted.
  * `accepted_ms_fonts_replace_the_liberation_aliases_and_can_be_removed`: uses a cabinet built in
    the test.
  * `failed_ms_fonts_download_leaves_nothing_behind`.
  * `public_builds_ship_no_ms_fonts`: the Dockerfile default is 0, `install()` never touches the MS
    fonts, and the cfg is identical to the image's.
* Existing installs made by the old installer have `msttcorefonts` but no `EULA-ACCEPTED.json`
  (`installed: true, acceptedAt: null`). The UI should ask once, then call
  `install_ms_fonts(true)` or `remove_ms_fonts()`.

**UI wiring (`desktop/ui` + `src-tauri`).** In Settings → Compiler, show
"Microsoft core fonts (optional)" with `MSFONTS_EULA_SUMMARY`, a link to `MSFONTS_EULA_URL`, and an
unticked "I accept the Microsoft EULA" checkbox. Only an explicit tick calls a new Tauri command that
runs `install_ms_fonts(true, progress)` on a thread, like `install_texlive`. Add `ms_fonts_status()`
to `compile_state()`, and offer "Remove". Also update the parity sentences in `docs/DESKTOP.md`
("same fonts" → "same free fonts; MS core fonts opt-in").

## 5. Trademarks

"Overleaf" is a trademark of Digital Science. Cloudleaf is not affiliated with or endorsed by
Overleaf. Policy:

* The product presents itself only as **Cloudleaf**: page titles, PWA manifest, UI text, emails,
  the Mac app and the example project.
* "Overleaf" appears only as **factual attribution**: `NOTICE`, `README`, this file, Settings →
  About ("based on Overleaf" + upstream links), and the login page footer ("free software under
  the AGPL-3.0, based on Overleaf. Source code").
* Code identifiers stay as they are: package names (`@overleaf/*`, `overleaf-editor-core`), CSS
  classes, meta names (`ol-*`), file names such as `overleaf-logo.svg` (whose content was already
  replaced by Cloudleaf marks, frontend patch 17), and comments.

How:
* The frontend's i18n uses `__appName__` = `ExposedSettings.appName` = `APP_NAME` ("Cloudleaf",
  `worker/src/pages/defaults.ts`). `scripts/brand-locales.mjs` replaced hard-coded product names
  in all 18 bundled locales with `__appName__`. It is idempotent, so re-run it after an upstream
  locale sync; `--check` is for CI.
* Five components had a hard-coded name and now read `appName`: git-sync merge modal, interstitial
  logo alt, CIAM layout, and the two email-settings prompts (frontend patch 20).
* Worker strings: the example project's `main.tex` (5×) and `dropboxAppName` → `APP_NAME`.

**Before → after.** The frontend was rebuilt with `frontend/scripts/locked-build.sh`. "Overleaf" as
a product word (capitalised, not part of a URL or identifier) was counted in `frontend/dist`
(scratch script `distscan.mjs`; mathjax and pdf.js excluded):

| | before | after |
|---|---|---|
| `"Overleaf"` tokens in `frontend/web/locales/*.json` | 961 | 2 |
| shipped (extracted) locale values mentioning Overleaf, all locales | 417 | 7 (2 Zotero, 5 `status.overleaf.com`) |
| dist locale chunks | 2178 | 36 (the 2 Zotero strings × 18 locale chunks, from the English fallback) |
| dist other JS | 59 | 57 (all listed below) |
| example project `main.tex` | 5 | 0 |

**Remaining intentional or unreachable mentions:**

| Where | Text | Why it stays |
|---|---|---|
| locales `zotero_sync_multiple_collections`, `zotero_sync_no_collection` | collection called "Overleaf" | literal name of a Zotero collection (Zotero module not shipped) |
| locales `github_sync_ref_not_found_description`, `github_sync_upstream_error` | `status.overleaf.com` | a URL in messages that no kept component uses (no source reference in `frontend/web`) |
| `cloudleaf-settings` About (5) | "based on Overleaf", upstream links, "LaTeX documentation (Overleaf)" → overleaf.com/learn | attribution / a third-party documentation link |
| login page footer (`worker/src/pages/auth.ts`) | "free software under the AGPL-3.0, based on Overleaf" | attribution + §13 source link |
| `worker/src/pages/html.ts` `FOOTER_ATTRIBUTION` | "Based on Overleaf (AGPL)" | exported constant, not rendered |
| `js/5169.js` (46) | `i18n-resources/writefull.ts` | Writefull's own UI strings (a third-party product that partners with Overleaf), only used by the Writefull integration, which never loads |
| `js/7975.js` (2) | thin/fat footer "Powered by Overleaf", "© Overleaf" | `ol-footer.showPoweredBy` is false and there is no fat footer |
| `js/pages/project-list.js` (3) | Server Pro "On-Premises" upsell | `ol-showGroupsAndEnterpriseBanner` is false |
| `js/codemirror-editor.js` (1) | spell-checker ignore list | not displayed |
| AI system prompts (`worker/src/ai/*`) | "Overleaf-style editor" | model instructions, not shown |

Server-rendered titles and meta (`worker/src/pages/html.ts`) already used `APP_NAME`. The PWA
manifest says Cloudleaf. The Mac app's strings (`desktop/ui`, `src-tauri`) contain no "Overleaf".
The Tauri bundle copyright line says "based on Overleaf Community Edition", which is attribution.
