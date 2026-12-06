# Compile container: local verification results (2026-12-04)

Host: Apple-silicon Mac, Docker Desktop. The image is linux/amd64, so everything below ran **emulated**
(Rosetta). Containers were run with `--memory 3g --cpus 2` to mirror the planned instance.
Reproduce with `compiler/scripts/measure.sh` (direct clsi API) and `compiler/dev/drive-harness.mjs` (through
the real Worker + CompilerDO + `ctx.container` under `wrangler dev`).

## Image

| | |
|---|---|
| Base | TeX Live from `texlive/texlive:TL2025-historic` (scheme-full, docs/src already excluded upstream) copied into `node:24.23.0-bookworm-slim` |
| Uncompressed | **5.46 GB** (`du -sx /`): TeX Live 4.65 GB, clsi + node_modules 338 MB, Debian/Node/apt ~450 MB, MS core fonts 6 MB, luaotfload cache 29 MB |
| Compressed | **2.43 GB** (`docker image inspect` content size) |
| Fits disk? | yes: 14 GB custom instance disk → ~8.5 GB scratch left |
| Build time | ~8 min cold (MS fonts download from SourceForge + `fmtutil-sys --all` ~2 min under emulation); ~3 min after source-only edits |
| Container ready | `/health` OK **1.2 s** after `docker run` (22 s on the very first run of a fresh image, page-in) |
| Runs as | `node` (uid 1000): tini → entrypoint → nginx :8080, agent 127.0.0.1:3020, clsi 127.0.0.1:3013 |

`wrangler deploy --dry-run` accepts the config (custom `instance_type: {vcpu: 2, memory_mib: 3072, disk_mb: 14000}`,
`image_build_context: "."`) and builds the image.

## Compile measurements (direct clsi API, `measure.sh`)

| Scenario | Status | latexmk runs | Wall | memory (docker stats, RSS w/o page cache) | cgroup `memory.peak` (incl. page cache) |
|---|---|---|---|---|---|
| sample-small, pdflatex, cold | success, 2.7 MB PDF | 2 | **2.7 s** | 278 MiB | 289 MiB |
| sample-large, xelatex + fontspec Arial, 218 pages, cold (fresh container) | success, 71 MB PDF | 3 | **18.7 s** | 480 MiB | 814 MiB |
| same, warm, full sync, no change | success | 1 | 13.8 s | 487 MiB | 898 MiB |
| same, warm, incremental (2 docs only) | success | 1 | 13.6 s | 468 MiB | 975 MiB |
| same, **fresh container + aux-cache restore** | success | **1** | **14.3 s** | 494 MiB | 822 MiB |
| infinite loop `\def\x{\x}\x`, timeout 15 s | **timedout** | – | 15.05 s | – | 261 MiB |
| minted + `\write18` | success, probe file says `shell-escape-works-node` | 3 | 3.4 s | – | 289 MiB |

Notes:
* The large sample document itself has LaTeX errors (`Division by 0` in graphics, missing U+2011 glyphs in Arial);
  clsi runs latexmk with `-f`, so it still produces the full 218-page PDF, as on Overleaf.
* Peak working memory ≈ 0.5 GB; 3 GiB leaves ample room (the cgroup peak includes reclaimable page cache).
* PDF is linearised by qpdf (`qpdf --check-linearization`: no errors); Range probe on the nginx output URL → `206 bytes 0-7/71477607 "%PDF-1.7"`.
* SyncTeX: `/sync/code?file=main.tex&line=70` → `{"pdf":[{"page":1,"h":72.0,"v":319.57,...}]}`; word count via texcount works.
* After the timeout: `TeX processes left: 0` (whole process group killed), status `timedout`, compile dir wiped (upstream semantics).

### Two image-level fixes found while measuring
1. **Stale `xelatex.fmt`** in the base image: every cold xelatex compile rebuilt the format into `TEXMFVAR`, and latexmk
   then saw `xelatex.fmt` as changed and forced an extra pass. Fixed by `fmtutil-sys --all` at build (cold 57.5 s → 50.6 s,
   and restored-aux compiles went from 2 runs to 1).
2. **xdvipdfmx PNG re-encoding at zlib level 9** took 44–45 s of the 51 s compile (`latexmk -time`: three xelatex passes
   ≈ 2 s each, xdvipdfmx 45.2 s). Measured on the sample's `output.xdv`: `-z 9` 44.3 s / 69.9 MB, `-z 6` **11.2 s / 71.4 MB**,
   `-z 3` 7.8 s / 76.3 MB, `-z 1` 6.9 s / 78.8 MB. The system latexmkrc now uses `xdvipdfmx -z 6` (cold 50.6 s → **18.7 s**).

### Aux-cache benefit
Cold large sample compile: 3 latexmk runs / 18.7 s. With the R2 aux snapshot (8 files, 775 KB: `.aux .toc .lof .lot .out
.fdb_latexmk .fls .synctex.gz`) restored before the first compile on a fresh container: **1 run / 14.3 s (−24 %)**, same as a
warm compile. The saving is ~2 s per avoided xelatex pass on this document (more for bibtex/biber or index-heavy projects,
which would otherwise need extra passes plus the bib tool). The snapshot also contains `output.synctex.gz`, which makes
SyncTeX work right after a wake without recompiling.

## End-to-end through workerd (`wrangler dev -c compiler/dev/wrangler.jsonc`)

Real `CompilerDO` with `ctx.container` (local Docker), blobs served from local R2 via
`interceptOutboundHttp('blobs.cloudleaf.internal', ctx.exports.CompilerBlobGateway)` with `enableInternet: false`.
`drive-harness.mjs` seeds projects in memory (no D1/ProjectDO) and calls the production routes in `compileApp`.

| Step | Result |
|---|---|
| small sample compile #1 (container cold start incl. health poll) | success, 2 runs, **5.5 s** |
| small sample compile #2 (incremental) | success, 1 run, 1.3 s |
| large sample compile #1 (160 binaries, ~100 MB, via the intercepted blob gateway) | success, 3 runs, **17.8 s**, 0 missing files in log |
| large sample compile #2 | success, 1 run, 13.5 s |
| Output via Worker route with `Range: bytes=0-7` | `206 bytes 0-7/71477606 "%PDF-1.7"` (proxied from container nginx) |
| `/project/:id/sync/code`, `/project/:id/wordcount`, `/project/:id/output/output.pdf` | `{"pdf":[{page:1,...}]}`, texcount JSON, `200 inline; filename="sample-large.pdf"` |
| Kill the container (simulated sleep) → DO status | `{"running":false,"ready":false,"syncedProjects":[]}` (monitor() reset) |
| Output URL after sleep | `206 Partial Content`, `Content-Range: bytes 0-7/71477607`, R2 ETag (served from the R2 copy) |
| `sync/code` after sleep | container restarted, aux snapshot restored (`force=1`), correct answer in ~1 s |
| Compile after sleep | success, **1 run** (aux restored from R2), 14.4 s |
| `DELETE /project/:id/output` | 204 |

## Unit tests

`npx vitest run --config worker/test/compiler/vitest.config.mts` → 3 files, 29 tests passed (container, R2 and DO storage mocked;
plain Node, no workerd needed).
