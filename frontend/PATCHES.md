# Cloudleaf frontend: vendored Overleaf code and patches

Source: `upstream/overleaf-cep` (Overleaf Extended CE). Layout mirrors the
monorepo so relative imports keep working:

| here | upstream |
|---|---|
| `web/` | `services/web/` (frontend, kept modules, locales, types, shared, webpack-plugins, babel config, public subset, `scripts/lezer-latex`, `app/src/infrastructure/PackageVersions.js`) |
| `libraries/{o-error,overleaf-editor-core,ranges-tracker,validation-tools}` | `libraries/*` (package.json: devDependencies/scripts removed) |
| `libraries/settings` | **replaced**: Cloudleaf stand-in for `@overleaf/settings` exposing only `overleafModuleImports` (from `web/config/settings.cloudleaf.js`) |
| `yarn.lock`, `.yarn/patches` | upstream lock, pruned by yarn to what we install |
| `cloudleaf-modules/*` | Cloudleaf-only frontend modules (see its README) |

Kept modules (`web/modules/`): bib-editor, full-project-search, git-sync
(`common` + `github` only), reference-picker, selected-word-count,
symbol-palette, template-gallery, track-changes and history-v1 (backend-only,
no frontend). Dropped: admin-tools, authentication, git-bridge, instance-stats,
launchpad, nextcloud-sync, project-inspection, python-runner, registration-page,
sandboxed-compiles, server-ce-scripts, token-api, user-activate, zotero,
git-sync/{gitlab,gitea}. Their `overleafModuleImports` keys are empty arrays.

## Patched upstream files (keep this list complete)

1. `web/frontend/js/features/ide-react/connection/connection-manager.ts`
   - socket.io connect options get `transports: ['websocket']`;
   - `tryReconnect()` sets `transports = ['websocket']` instead of
     `['xhr-polling']` + websocket while `websocketFailureCount < RETRY_WEBSOCKET`.
   Reason: the ProjectDO only implements the websocket transport (no xhr-polling fallback).
2. `web/frontend/stylesheets/modules/all.scss` — removed the six
   `modules/admin-tools/frontend/styles/*` imports (module dropped).
3. `web/tsconfig.json` — `paths` for `@overleaf/*`/`overleaf-editor-core`
   point to `../libraries/*` (was `../../libraries/*`; one level shallower here).
   Webpack uses these paths via `resolve.tsconfig`.
4. `web/modules/symbol-palette/frontend/recognition/assets/model.ort` — **deleted**
   (29.6 MB > 25 MiB Workers asset limit). The webpack config replaces the import
   with the empty `web/config/empty-model.ort`; the draw-a-symbol recogniser
   (behind the `symbol-recognition` split test, off) shows its "unavailable" state.

5. `web/frontend/js/features/command-palette/hooks/use-command-registry-source.tsx`
   - adds `'manage-template'` (Publish as template) to the fixed allow-list;
   - after the allow-list, appends every registered command whose id starts with
     `cloudleaf-` (AI module: `cloudleaf-ai-{command,table,align,fix}`; labels
     already carry an "AI: " prefix). The palette itself is behind the
     `command-palette` split test, enabled in `worker/src/pages/defaults.ts`.
6. `web/modules/template-gallery/frontend/js/features/template-gallery/components/template-gallery-entry.tsx`
   and `.../features/template/components/template-preview.tsx` — the
   `<img src="/template/:id/preview?…&style=thumbnail|preview">` (upstream:
   filestore ImageMagick PNG) is replaced by `<TemplatePdfImage>`, which renders
   page 1 of the template PDF with pdf.js on a canvas (placeholder when the
   template has no PDF).

7. `web/frontend/stylesheets/pages/editor/review-panel.scss` — in the editor toolbar the
   review-mode switcher hid its label on `:hover/:focus-within` even while the first-use
   `-expanded` class shows it, so the button shrank between mousedown and mouseup and the
   Editing/Reviewing menu could not be opened by clicking the label (found by e2e). The hide
   rule now skips `.review-mode-switcher-toggle-button-expanded`.

8. `web/frontend/js/features/project-list/components/new-project-button/upload-project-modal.tsx`
   — "Upload project (.zip)" uses `useCloudleafProjectUploader` (see `project-list/cloudleaf/` below)
   instead of `useProjectUploader` + XHRUpload, shows "Importing file N of M: path" under the Uppy
   dashboard, and, when some entries were skipped (e.g. > 50 MB), lists them with an "Open project"
   button instead of opening the editor right away. Reason: a whole zip cannot go through the Worker
   (100 MB body cap, 128 MB memory), so zips > 20 MB are unpacked in the browser and imported file by
   file (`POST /project/new/import` → `POST /project/:id/upload` per entry → `POST
   /project/:id/import/finish`). Smaller zips still use the server-side `POST /project/new/upload`.
   The modal accepts zips up to 2 GB; `ExposedSettings.maxUploadSize` (50 MB) stays the per-file limit.
9. Branding (Cloudleaf):
   - `web/frontend/js/shared/components/sidebar/ds-nav-overleaf-logo.tsx` — the
     "Overleaf, A Digital Science Solution" logo is replaced by the app name (`ExposedSettings.appName`).
   - `web/frontend/js/shared/components/sidebar/sidebar-lower-section.tsx` — the hard-coded
     "Overleaf CE+" label under the account menu shows the app name instead.
   - `web/frontend/js/features/project-list/components/notifications/user-notifications.tsx` — the
     (visually hidden) screen-reader survey banner `<AccessibilitySurveyBanner />` is removed.
   - Not patches: the footer comes from `ol-footer` meta (`worker/src/pages/index.ts`:
     `showPoweredBy: false`, `rightItems: []`) and the server-rendered `thinFooter()`
     (`worker/src/pages/html.ts`). The "Based on Overleaf (AGPL)" text was removed from the UI
     (Cloudleaf branding); the license stays in the repository.

No other upstream source file is modified.

Cloudleaf-added source files inside upstream directories:
- `web/frontend/js/features/project-list/cloudleaf/` (used by patch 8):
  `zip-reader.ts` (random-access zip reader: central directory incl. zip64, per-entry
  `File.slice` + `DecompressionStream('deflate-raw')`, ignore rules / top-folder strip like the
  server; unit-tested in `worker/test/api/zip-reader.test.ts`), `zip-import.ts` (the import flow and
  the `CloudleafZipImport` Uppy uploader plugin), `use-cloudleaf-project-uploader.ts` (the hook).
- `web/modules/template-gallery/frontend/js/features/template/components/template-pdf-image.tsx`
  (used by patch 6; lazy-loads `@/features/pdf-preview/util/pdf-js`).
- `web/public/seed-templates/<id>.pdf` (**seed-templates**) — PDFs of the three
  built-in templates (`worker/src/templates/seed.ts`), served by the Worker as
  their previews (copied to R2 on first request). Regenerate after editing a
  seed source: write the files of `SEED_TEMPLATES[i].files` to a directory and run
  `docker run --rm --network none -v "$PWD":/w -w /w texlive/texlive:TL2025-historic latexmk -pdf main.tex`.

## Cloudleaf-added build files (not patches)

- `web/webpack.config.cloudleaf.js` — the build config used. Derived from
  upstream `webpack.config.js` + `webpack.config.prod.js` (kept verbatim, unused).
  Differences: explicit entry list (ide, ide-detached, project-list,
  user/settings, token-access, template-gallery pages, marketing, bootstrap,
  main-style); output `../dist`; no source maps; no pyodide/highlight.js/
  writefull; copies `public/` statics and `socket.io-client/dist/socket.io.js`
  → `dist/socket.io/socket.io.js` (fork 0.9.17-overleaf-6 from the GitHub
  tarball, as in upstream services/real-time); skips `tr_TR` hunspell files
  (36 MB); `model.ort` stub (above); postcss-loader `sourceMap: true` (needed
  by resolve-url-loader without devtool); explicit `@`, `@shared`, `@modules`, `@ol-types`, `@cloudleaf-modules` aliases so code outside web/ (cloudleaf-modules) resolves them.
- `web/config/settings.cloudleaf.js` — every `overleafModuleImports` key;
  auto-discovers `cloudleaf-modules/*/index.{cjs,js,mjs,json}`.
- `web/config/empty-model.ort`, `web/package.json`, `package.json`,
  `.yarnrc.yml` (node-modules linker, lifecycle scripts disabled),
  `scripts/check-dist.mjs`, `cloudleaf-modules/placeholder/`.
- `web/public/` contains only the statics the pages/CSS reference (favicons,
  web manifest, robots.txt, `img/` top-level + ol-brand, material-icons, flags,
  website-redesign gallery icons and 3 CSS images).

## Build

    cd frontend
    yarn install          # yarn 4.18 via corepack; ~860 MB node_modules
    yarn build            # webpack (production) → frontend/dist, then scripts/check-dist.mjs
    yarn build:dev        # unminified, eval source maps

`frontend/dist/manifest.json` is read at runtime by `worker/src/pages/manifest.ts`
(through the ASSETS binding), so the Worker needs no rebuild when assets change.

## Updating from upstream

Re-copy the directories above, re-apply patches 1–4 (diff against
`upstream/overleaf-cep`), re-check new `importOverleafModules('<key>')` keys
(`grep -rhoE "importOverleafModules\(\s*'[A-Za-z]+'" web/frontend web/modules`)
and add them to `web/config/settings.cloudleaf.js`.

## gitsync

Backend: `worker/src/gitsync/` (PAT + one-way push; routes keep the
upstream `/user/github-sync/*` and `/project/:id/github-sync/*` shapes). The upstream UI assumes
OAuth + two-way merge; these minimal patches adapt it to a pasted fine-grained PAT and "Push now".
All under `web/modules/git-sync/common/frontend/js/components/` (UI text is plain English, no new
locale keys):

Added (Cloudleaf-only):
- `cloudleaf/pat-form.tsx` — token input (`POST /user/github-sync/token`) + required PAT permissions.
- `cloudleaf/backup-settings.tsx` — all-projects backup repo (`/user/github-sync/backup[/push]`):
  repo, branch, schedule, "Back up now", status/errors.
- `cloudleaf/push-settings.tsx`, `cloudleaf/schedule-select.tsx`, `cloudleaf/util.ts` — per-project
  push status (last push, progress of batched exports, rate-limit/error messages) + schedule
  (off/hourly/daily, `POST /project/:id/github-sync/settings`).

Patched upstream files:
1. `git-sync-widget.tsx` (Account settings) — "Link" opens the PAT form instead of
   `href=/user/github-sync/oauth2` (auto-opens when the URL hash is `#github-sync`, which the OAuth
   routes redirect to); renders `BackupSettings` when linked.
2. `modals/git-sync-need-auth-modal.tsx` — PAT form instead of the OAuth popup; new optional
   `onLinked` prop.
3. `modals/git-sync-modal.tsx` — passes `onLinked={() => setModalStatus('loading')}` to (2).
4. `modals/git-sync-export-modal.tsx` — "Link existing repository" mode (default; datalist from
   `/user/github-sync/repos`) next to the upstream "Create" form; schedule select; body gains
   `mode`, `repoFullName`, `schedule`; shows `err.data.message` when the server sends no `key`.
5. `modals/git-sync-merge-overview-modal.tsx` — renders `PushSettings` from the overview's
   `cloudleaf` field; the "Sync" button reads "Push now".
6. `modals/git-sync-merge-modal.tsx` — spinner text "Pushing to GitHub…".
7. `import-from-git-menu.tsx` — renders nothing (import from GitHub is not supported; push only).

Upstream backend files under `web/modules/git-sync/**/app/` are unused (not bundled).

## settings

Cloudleaf settings view at `/settings` (`/user/settings` → 302 `/settings`; the fragment, e.g.
`#github-sync`, survives the redirect). Backend: `worker/src/api/routes/cloudleaf-settings.ts`
(+ migration `worker/migrations/0600_cloudleaf_settings.sql`), renderer `renderCloudleafSettingsPage`
in `worker/src/pages/index.ts`, tests `worker/test/settings/`.

Added (Cloudleaf-only):
- `web/frontend/js/pages/cloudleaf-settings.tsx` — page entry (`#cloudleaf-settings-root`).
- `web/frontend/js/features/cloudleaf-settings/**` — root (search + categories + URL hash), registry
  of categories/settings, context (Overleaf prefs via `POST /user/settings`, Cloudleaf prefs via
  `POST /api/cloudleaf/settings`), sections, `cloudleaf-settings.scss` (themed tokens only),
  `compile-defaults.ts`, `util/search.ts` (unit-tested in `worker/test/settings/search.test.ts`).
  Embeds `GitHubSyncWidget` (git-sync module) and, through a lazy `require.context`, the backups
  agent's `features/cloudleaf-backup/backup-settings.tsx` (`BackupSettings`; placeholder if absent).

Build file: `web/webpack.config.cloudleaf.js` — new entry `'pages/cloudleaf-settings'`.

Patched upstream file:
10. `web/frontend/js/shared/context/local-compile-context.tsx` — the defaults of the per-project
    `draft:<id>` / `stop_on_first_error:<id>` persisted toggles come from
    `cloudleafCompileDefault()` (meta `ol-cloudleafCompileDefaults`, Settings → Compiler) instead
    of `false`. A value already stored for a project still wins.

Also changed: `cloudleaf-modules/ai/settings-store.ts` — the AI inline mode is stored server-side
(`aiInlineMode` in `/api/cloudleaf/settings`) with localStorage as cache/fallback.

## dashboard & theme

Dashboard redesign, orange accent theme, Cloudleaf logo. Backend:
`worker/src/api/routes/folders.ts` (`/api/cloudleaf/folders*`), `worker/src/api/routes/search.ts`
(`GET /api/cloudleaf/search?q=`, `POST /api/cloudleaf/search/reindex`), `worker/src/api/search-index.ts`
(D1 FTS5 trigram index `doc_search`, fed by a debounced hook in `worker/src/project-do/index.ts`),
migration `worker/migrations/0500_folders_search.sql`, tests `worker/test/api/{folders,search}.test.ts`.

Added (Cloudleaf-only):
- `web/frontend/js/features/project-list/components/cloudleaf/` — `cloudleaf-dashboard.tsx` (layout:
  top bar = logo · master search · New project · `BackupButton` (lazy, from
  `features/cloudleaf-backup/backup-button.tsx`); sidebar; main table), `cloudleaf-sidebar.tsx`
  (All / Recent / nested folder tree with create/rename/move/delete + drag-and-drop targets / Archived /
  Trash / Settings link to `/settings` + theme toggle), `folders-context.tsx` (folders, project →
  folder map, current view ↔ URL `?folder=<id>` / `?view=recent` / `/project/{archived,trashed}`),
  `master-search.tsx` (⌘K/Ctrl+K, grouped results, keyboard navigation; content hits open
  `/project/:id?doc=<docId>#cl-line=<n>`), `folder-modals.tsx` (folder picker, confirm),
  `move-to-folder.tsx` (row action + bulk toolbar button).
- `web/frontend/stylesheets/cloudleaf/{all,theme,dashboard}.scss` — `theme.scss` re-points Overleaf's
  accent palette (`--green-*`, `--bg-accent-0*`, `--link-web*`) to an orange ramp under `:root:root`
  (lazily loaded chunk CSS re-emits the `:root` palette), keeps `--content-positive` green, switches
  text on orange fills to `--cl-on-accent` (#1F1300, 6.9:1 on #F38020), orange focus rings, and swaps
  the editor home-button / loading-screen logos via their CSS variables. Contrast table in the file.
- `web/public/img/cloudleaf/` — `mark.svg` (cloud + leaf), `mark-grey.svg`, `mark-white.svg`,
  `logo.svg` / `logo-dark.svg` (mark + wordmark), status favicons, `icon-{16,32,180,192,512}.png`,
  `favicon.ico`, `site.webmanifest`. Generated from the mark paths (Playwright render).
- `cloudleaf-modules/deep-link/` — `sourceEditorExtensions` entry: after the editor opens the
  `?doc=` deep-linked doc, selects line `#cl-line=<n>`, scrolls it into view, clears the hash.

Replaced statics (same file names, Cloudleaf artwork): `web/public/favicon.svg`,
`favicon-{compiled,compiling,error}.svg`, `mask-favicon.svg`, `favicon.ico`, `favicon-16x16.png`,
`favicon-32x32.png`, `apple-touch-icon.png`, `web.sitemanifest.json`.

Patched upstream files:
11. `web/frontend/stylesheets/main-style.scss` — `@import 'cloudleaf/all'` appended (last, so the
    theme overrides win).
12. `web/frontend/js/features/project-list/components/project-list-root.tsx` — renders
    `CloudleafDashboard` (also when there are no projects) instead of `ProjectListDsNav` /
    `WelcomePageContent` (no Templates nav item, no "Cloudleaf" sidebar label, no footer).
13. `web/frontend/js/features/project-list/context/project-list-context.tsx` — new
    `cloudleafScope` / `setCloudleafScope` (a list transform applied after the filter: folder scoping,
    Recent = 15 most recently modified) and `loadedProjects` exposed in the context value;
    `currentFilterProjectsCount` honours the scope.
14. `web/frontend/js/features/project-list/components/table/project-list-table-row.tsx` — rows are
    `draggable`; the drag payload (`application/x-cloudleaf-projects`) is the selection when the row
    is selected, else the row's project.
15. `web/frontend/js/features/project-list/components/table/cells/actions-cell.tsx` — adds
    `MoveToFolderButtonTooltip` (renders nothing outside the Cloudleaf dashboard, or for
    archived/trashed projects).
16. `web/frontend/js/features/ide-react/components/toolbar/logos.tsx` — home-button logo
    `aria-label="Cloudleaf"` (the image itself comes from `--redesign-toolbar-logo-url`, theme.scss).

## Branding follow-up (2026-12-05)
- 17. Overleaf brand SVGs (`public/img/ol-brand/overleaf*.svg`, `js/shared/svgs/overleaf*.svg`) overwritten in place with Cloudleaf marks/wordmarks, so every remaining upstream reference (PDF-pane placeholder, loading screens, navbars, interstitials) shows Cloudleaf.
- 18. Settings opens as an overlay on the dashboard (`project-list/components/cloudleaf/settings-overlay.tsx`, iframe of `/settings?embed=1`; Cmd/Ctrl+, ; Esc/✕/backdrop close; reloads on close if something was saved).

## Dashboard dropzone (2026-12-05)
No upstream files changed (no new numbered patch). Cloudleaf-only additions:
- `project-list/components/cloudleaf/dropzone.tsx`: OS file drag and drop anywhere on `/project`. A `.zip` becomes a
  project. A folder becomes a project named after it, with its whole tree. Loose files dropped on a project row are
  uploaded into that project's root, with the editor's overwrite prompt for existing names. Loose files dropped
  elsewhere open a "Create a new project from N files" dialog. New projects go to the sidebar folder under the
  pointer, else to the folder being viewed. The window overlay appears only for drags whose `types` include `Files`
  and that did not start on the page. A progress toast per item has Cancel and an "Open project" link (no
  auto-navigation). An aria-live status line announces the drop target and the results. The top-bar "Upload" menu
  (`DropzoneUploadMenu`) gives the same imports without drag (folder via `webkitdirectory`, files or zips).
- `project-list/components/cloudleaf/dropzone-collect.ts`: reads drops through `webkitGetAsEntry` (falls back to
  `getAsFileSystemHandle`) and walks folders. It uses the zip-import ignore rules plus hidden folders and
  `node_modules`, and stops at 2000 files. Unit-tested in `worker/test/api/dropzone-collect.test.ts`.
- `project-list/cloudleaf/zip-import.ts` refactor (same behaviour for the upload modal): adds `importFilesAsProject`,
  `uploadProjectFile`, `importZip` and AbortSignal support.
- Hooks: `cloudleaf-dashboard.tsx` (wraps in `CloudleafDropzone`, adds `DropzoneUploadMenu`, `data-cl-drop-folder` on
  subfolder chips, empty-state tip) and `cloudleaf-sidebar.tsx` (`data-cl-drop-folder` on folder rows and "All
  projects"). Styles are at the end of `stylesheets/cloudleaf/dashboard.scss`.

## Trademark hygiene (2026-12-06)
"Overleaf" is a trademark of Digital Science; the UI must not present Cloudleaf as Overleaf
(policy: docs/LICENSING.md).
- 19. `web/locales/*.json` (all 18 locales, all bundled): every product-name use of "Overleaf" in a
  value is replaced by `__appName__` (i18next default variable = `ExposedSettings.appName` =
  "Cloudleaf"), by `scripts/brand-locales.mjs` (idempotent; **re-run after every upstream locale
  sync**, `--check` for CI). Kept: domains (`status.overleaf.com`) and the two Zotero messages that
  name a literal "Overleaf" collection. Keys are unchanged.
- 20. Hard-coded product names now read `ExposedSettings.appName`:
  `web/modules/git-sync/common/frontend/js/components/modals/git-sync-merge-overview-modal.tsx`
  (`const appName = 'Overleaf'`), `web/frontend/js/shared/components/interstitial.tsx` (logo alt),
  `web/frontend/js/shared/components/layouts/ciam-layout.tsx` (visually hidden brand),
  `web/frontend/js/features/settings/components/emails/{add-email,add-secondary-email-prompt}.tsx`.
- Left as is (not reachable in Cloudleaf, listed in docs/LICENSING.md): thin/fat footer "Powered by
  Overleaf"/"© Overleaf" (`showPoweredBy: false`, no fat footer), the Server Pro upsell in
  `groups-and-enterprise-banner.tsx` (`ol-showGroupsAndEnterpriseBanner` is false), the Writefull
  integration texts in `web/frontend/js/i18n-resources/writefull.ts` (third-party product, its UI
  is never loaded), the spell-checker ignore list in the CodeMirror bundle.

## Project sharing (2026-12-06)
Server: `worker/src/api/routes/sharing.ts` (invites, members, leave, transfer-ownership, `/user/contacts`).
- 21. Share modal, Cloudleaf sends no email. New file `share-project-modal/components/cloudleaf-sharing.tsx`
  (English-only strings, no locale keys) provides `CopyInviteLinkButton` (fetches
  `GET /project/:id/invite/:inviteId/link`, copies it, and also shows it in a read-only field when the
  clipboard is unavailable), `CloudleafSharingNotice` (hint from the `ol-cloudleafSharing` meta: Access mode
  says "add their email to your Cloudflare Access policy"; password mode says they need an account; the
  password-mode instance admin gets the "Also let them create a Cloudleaf account" checkbox) and
  `cloudleafInviteExtras()`. Upstream files touched:
  `share-project-modal/components/invite.tsx` ("Copy invite link" for owners next to "Resend" in the legacy
  row and in the sharing-updates row), `share-project-modal/components/send-invites.tsx` (renders
  `CloudleafSharingNotice` under the invite form), `share-project-modal/utils/api.ts` (`sendInviteParams`
  adds `cloudleafCreateAccount` from `cloudleafInviteExtras()`).
- Link sharing stays off without a frontend patch: the editor page no longer lists `link-sharing` in
  `ol-capabilities` (worker/src/pages/index.ts), so `LinkSharing` renders nothing.
- Instant PDF on open: `features/pdf-preview/util/compiler.ts` (`compile()`), for the compile-on-load only,
  first calls `POST /project/:id/compile/last` with the same body. A stored successful build is shown at once
  (served from R2, no compile container start); if the project is unchanged since (`fresh`), no compile runs,
  otherwise the normal compile follows with the old PDF still visible. The Worker also replays an unchanged
  project's last build for any `auto_compile=true` request (worker/src/compiler/routes.ts).
