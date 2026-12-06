# Development and contributing

## Project layout

| Piece | Where |
|---|---|
| Overleaf React frontend (vendored, patched; see [frontend/PATCHES.md](https://github.com/agadin/cloudleaf/blob/main/frontend/PATCHES.md)) | `frontend/` → static assets in `frontend/dist` |
| Cloudleaf frontend modules (AI assistant and others) | `frontend/cloudleaf-modules/` |
| Worker (Hono): auth, API, HTML pages | `worker/src/{api,auth,pages,index.ts}` |
| Live editing (socket.io 0.9 + ShareJS OT), one Durable Object per project | `worker/src/project-do` |
| History (versions, diffs, labels, restore) | `worker/src/history` |
| Compile: CompilerDO → container (TeX Live 2025, clsi) | `worker/src/compiler`, `compiler/` (patches: [compiler/PATCHES.md](https://github.com/agadin/cloudleaf/blob/main/compiler/PATCHES.md)) |
| AI (Workers AI, OpenAI-compatible, Anthropic) | `worker/src/ai`, `frontend/cloudleaf-modules/ai` |
| GitHub sync, encrypted backups | `worker/src/gitsync`, `worker/src/backup`, `tools/clbak-decrypt.mjs` |
| Folder/cloud sync API for the Mac app | `worker/src/sync` |
| D1 migrations | `worker/migrations` |
| Shared types and the `Env` interface | [worker/src/contracts.ts](https://github.com/agadin/cloudleaf/blob/main/worker/src/contracts.ts) |
| Docker self-hosting (workerd entry, launcher, compose) | `selfhost/` |
| Mac app (Tauri 2 + workerd + Rust sync engine + native TeX Live) | `desktop/` |
| Setup script | `scripts/setup.mjs`, `scripts/lib/` |
| Worker tests | `worker/test/<module>/` |
| Browser end-to-end scenarios | `tests/e2e/` ([README](https://github.com/agadin/cloudleaf/blob/main/tests/e2e/README.md)) |

## Local development

Prerequisites as for [Deploy on Cloudflare](Deploy-on-Cloudflare): Node.js 20+, `npm ci` in the repository root,
and the built frontend.

```sh
npm ci
(cd frontend && corepack enable && yarn install)
frontend/scripts/locked-build.sh       # builds frontend/dist (same as `yarn build`, but serialises concurrent builds)

node scripts/setup.mjs --local         # wrangler.jsonc with placeholders + .dev.vars with random local secrets
npx wrangler d1 migrations apply cloudleaf --local
npx wrangler dev --enable-containers=false      # add Docker + drop the flag to compile
```

- In Access mode, `.dev.vars` sets `DEV_USER_EMAIL` with an empty `ACCESS_AUD`: you are signed in as that user
  without a login (development only). With `--local --auth password` it writes a `SETUP_TOKEN` instead and you go
  through `/setup-admin`.
- Compiling locally needs Docker and the upstream sources in `upstream/overleaf-cep`
  (`git clone https://github.com/yu-i-i/overleaf-cep upstream/overleaf-cep`).
- If your `wrangler.jsonc` has a custom-domain route, add `--local-upstream localhost:8787` (your dev port) so
  generated links such as invites point at your dev server.

## Tests

Type check and Worker test suites (each module under `worker/test/` has its own vitest config and runs in the
Workers runtime):

```sh
npx tsc -p .
for c in worker/test/*/vitest.config.mts; do npx vitest run -c "$c"; done
npx vitest run -c worker/test/ai/vitest.config.mts      # a single suite
```

Setup script tests:

```sh
node --test scripts/test/*.test.mjs
```

Self-hosting tests:

```sh
npx vitest run -c selfhost/test/vitest.config.mts            # adapter and launcher
npx vitest run -c selfhost/test/workers/vitest.config.mts    # the self-host entry around the real Worker in workerd
node selfhost/test/smoke.mjs --url … --setup-token … [--compile]   # against a running stack
```

Mac app (Rust workspace):

```sh
cd desktop
cargo test --workspace
```

CI workflows live in `.github/workflows/` (`ci.yml`, `selfhost.yml`, `release.yml`).

## Building the Mac app

Needs Rust, the Xcode command line tools, Node.js, `npm ci` in the repository root and in `desktop/`, and the built
frontend. See [docs/DESKTOP.md](https://github.com/agadin/cloudleaf/blob/main/docs/DESKTOP.md#build-from-source)
and, for signed and notarized releases,
[docs/RELEASING.md](https://github.com/agadin/cloudleaf/blob/main/docs/RELEASING.md).

```sh
cd desktop
npm test          # cargo test
npm run build     # builds Cloudleaf.app
```

## Contributing

- Read [CHANGELOG.md](https://github.com/agadin/cloudleaf/blob/main/CHANGELOG.md) for recent changes; the Mac app
  and the server share one version number (Semantic Versioning).
- New configuration keys belong in `wrangler.example.jsonc`, which must stay in sync with the real config
  (`scripts/test/setup-lib.test.mjs` checks this), and, for self-hosting, in `selfhost/.env.example`.
- Changes to vendored upstream files are listed in `frontend/PATCHES.md` and `compiler/PATCHES.md`.
- `THIRD_PARTY_LICENSES.md` is generated: run `node scripts/third-party-licenses.mjs` after dependency changes
  (`--check` is what CI runs).
- The product is called Cloudleaf. "Overleaf" appears only as factual attribution; after an upstream locale sync,
  re-run `node scripts/brand-locales.mjs`.

## Licensing

Cloudleaf is free software under the **GNU Affero General Public License v3.0**
([LICENSE](https://github.com/agadin/cloudleaf/blob/main/LICENSE)), inherited from Overleaf: it contains and
modifies code from Overleaf Community Edition by way of Overleaf Extended CE (`yu-i-i/overleaf-cep`), both
AGPL-3.0.

- If you run a modified Cloudleaf for other people over a network, the AGPL requires you to offer them the source
  of your version. Settings → About and the login page link to it; set `SOURCE_URL` to your fork.
- Origin, upstream copyright lines and trademarks: [NOTICE](https://github.com/agadin/cloudleaf/blob/main/NOTICE).
  Third-party components:
  [THIRD_PARTY_LICENSES.md](https://github.com/agadin/cloudleaf/blob/main/THIRD_PARTY_LICENSES.md).
- The Microsoft core fonts are never redistributed. Details:
  [docs/LICENSING.md](https://github.com/agadin/cloudleaf/blob/main/docs/LICENSING.md).

Cloudleaf is an independent project, not affiliated with or endorsed by Overleaf or Digital Science. "Overleaf" is
a trademark of its owner.
