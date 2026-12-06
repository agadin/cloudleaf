# Cloudleaf browser end-to-end scenarios

Playwright (Chromium) scripts that drive a **running** Cloudleaf in a real browser. Plain Node ESM:
no test runner. Each step prints `PASS`/`FAIL`, saves screenshots, and the script exits 1 if a step failed.

| Script | Covers |
|---|---|
| `s1-dashboard.mjs` | blank + example project, rename, tag, clone, trash/restore, permanent delete, zip upload (`samples/*.zip`) |
| `s2-editor.mjs` | editor load, outline, file tree CRUD, image upload, visual editor, symbol palette, spell check, word count, project search, command palette AI commands (graceful AI error) |
| `s3-collab.mjs` | two browser contexts: presence/cursor, concurrent typing, emoji, 60 KB paste, real socket drop → reconnect catch-up |
| `s4-review.mjs` | comment, reply, resolve/reopen, track changes, accept/reject, chat (all checked live in the other context) |
| `s5-history.mjs` | versions list, diff, label, restore a file, restore the whole project |
| `s6-compile.mjs` | compile button. Without a container it expects a clean "Server Error" state. Set `EXPECT_PDF=1` when a compiler container is running. |
| `s7-dropzone.mjs` | dashboard drag-and-drop. Drops are simulated with in-page DataTransfers, and folders use mock `webkitGetAsEntry` entries. Covers: zip → project, zip on a sidebar folder, folder → project inside the selected folder, files on a row (overwrite prompt), loose files → "create project" dialog, multi-item drop, ignored-only drop, cancelling a >20 MB browser-side import (partial project removed), the keyboard Upload menu, an internal project→folder drag (no overlay), and the upload modal unaffected |

## Run

```sh
# 1. app (repo root)
(cd frontend && corepack yarn build)
npx wrangler d1 migrations apply cloudleaf --local
npx wrangler dev --enable-containers=false        # .dev.vars: DEV_USER_EMAIL, SIGNING_KEY, GITHUB_TOKEN_KEY

# 2. tests (separate package, not part of the root install)
cd tests/e2e
npm install && npx playwright install chromium
node run-all.mjs                 # all scenarios
node run-all.mjs s3 s4           # a subset (name prefixes)
HEADED=1 node s4-review.mjs      # watch one scenario
```

Environment variables:
- `BASE_URL`: default `http://localhost:8787`.
- `SHOTS_DIR`: where screenshots go. Default `$TMPDIR/cloudleaf-e2e-shots`. Failed steps save `FAIL-<step>.png`.
- `SAMPLES_DIR`: default `<repo>/samples`. That folder is gitignored, so you need a local copy.
- `ZIPS`: comma-separated zip names for s1. Default `sample-small.zip,sample-large.zip`.
- `MAX_UPLOAD_MB`: default 2048 (the project-zip limit of the upload modal). A zip larger than this must be rejected with Uppy's visible "exceeds maximum allowed size" message. Zips over 20 MB are unpacked in the browser and uploaded file by file; s1 checks that the imported file count matches the zip.
- `IMAGE`: the image s2 uploads.
- `EXPECT_PDF`: s6 waits for a rendered PDF instead of the error state.

Notes:
- Each run creates new projects with a timestamp suffix. Nothing is cleaned up except the s1 clone.
- Scripts read editor text through CodeMirror (`.cm-content`.cmView.view). Selections for "Add comment" are made with the mouse, because the review tooltip only reacts to user selections.
- s3 drops A's websocket with `context.routeWebSocket` plus `setOffline`. `setOffline` alone does not close an open socket.
- Expected console noise: AI endpoints answer 502 locally (AI Gateway not configured), and `ERR_INTERNET_DISCONNECTED` during the s3 offline step.
