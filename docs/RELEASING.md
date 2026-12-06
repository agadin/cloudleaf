# Releasing the Mac app

The macOS app (`desktop/`) is shipped as a **Developer ID–signed, notarized and stapled `.dmg`** plus an
**auto-update feed** (`latest.json`) on GitHub Releases. One script does everything:
`desktop/scripts/release.sh`. It runs on the maintainer's Mac or in CI (`.github/workflows/release.yml`).

## What the release contains

```
Cloudleaf.app/Contents/
  MacOS/cloudleaf-desktop          the app (Tauri 2, Rust)          hardened runtime, no entitlements
  MacOS/workerd                    the local Cloudleaf server (V8)  hardened runtime + com.apple.security.cs.allow-jit
  Resources/server-kit/            prebuilt local server: workerd config template, frontend assets,
                                   seed database + D1 migrations (desktop/scripts/build-server-kit.mjs)
```

The packaged app needs **no source checkout, Node or npm**: the server kit is the same Worker bundle and
Miniflare-assembled workerd config the development build creates on the fly, prepared once at build time
with fixed-width placeholders that the app fills in (data directory, per-install secrets, ports, per-launch
compile token). Developers can still point the app at a checkout (Settings → General).

TeX Live is **not** in the bundle: the user installs it from Settings → Compiler into
`~/Library/Application Support/Cloudleaf/texlive-2025`; those binaries run as ordinary child processes
(signed by their own build, unaffected by the app's hardened runtime).

### Entitlements (minimum that works)

| binary | entitlements | why |
|---|---|---|
| `cloudleaf-desktop` | none | WebKit's JIT runs in Apple's WebContent process; network, Keychain, child processes need nothing outside the App Sandbox |
| `workerd` | `com.apple.security.cs.allow-jit` (`desktop/src-tauri/entitlements/workerd.plist`) | V8 needs `MAP_JIT`; without it workerd aborts at start ("Failed to reserve virtual memory for CodeRange") — verified |

## Versioning

1. Bump the version in `desktop/src-tauri/tauri.conf.json` **and** `desktop/src-tauri/Cargo.toml` (and
   `desktop/package.json`), add a `## [x.y.z]` section to `CHANGELOG.md`.
2. Tag `vx.y.z` — CI refuses a tag that does not match `tauri.conf.json`.

The bundle identifier is a single value: `identifier` in `desktop/src-tauri/tauri.conf.json`
(`com.alexandergadin.cloudleaf`). A fork that ships its own build should change it (and the updater
endpoint/key below).

## One-time setup (maintainer's Mac)

1. **Developer ID certificate** in the login keychain:
   `security find-identity -v -p codesigning` must list `Developer ID Application: … (TEAMID)`.
2. **Notarization credentials** — stored in the keychain once, never in the repo. Create an app-specific
   password at <https://account.apple.com> → Sign-In and Security → App-Specific Passwords, then:

   ```sh
   xcrun notarytool store-credentials cloudleaf-notary --apple-id <your Apple ID email> --team-id <TEAM_ID>
   ```

   (`release.sh` checks for the `cloudleaf-notary` profile; without it, it builds and signs, prints this
   command and stops before notarizing, exit code 3.)
3. **Updater key** — see below. Generate it once with
   `npx tauri signer generate -w ~/.config/cloudleaf/updater.key` (keep it outside the repo).
4. `npm ci` (repo root), `cd desktop && npm ci`, Rust stable, Xcode command line tools.

## Release (local)

```sh
frontend/scripts/locked-build.sh          # or: cd frontend && yarn build
desktop/scripts/release.sh                # → desktop/target/release-artifacts/
```

Steps performed: server kit → `tauri build --bundles app` → copy kit + `workerd` into the bundle →
`codesign --options runtime --timestamp` inside-out (workerd with its entitlement, then the app) →
`codesign --verify --deep --strict` → notarize the app (`notarytool submit --wait`) → `stapler staple` →
DMG (`hdiutil`, signed) → notarize + staple the DMG → `spctl` checks → updater archive
`Cloudleaf_<v>_aarch64.app.tar.gz` + minisign signature → `latest.json` → `SHA256SUMS`.

Options: `--no-notarize` (signed only), `--skip-build` (re-sign/notarize the last build), `--out DIR`.

Upload to the GitHub release `v<version>`: the `.dmg`, `.app.tar.gz`, `.app.tar.gz.sig`, `latest.json`,
`SHA256SUMS`. Publish the release (not draft, not pre-release) — the app's updater reads
`https://github.com/agadin/cloudleaf/releases/latest/download/latest.json`.

## Release (CI)

`.github/workflows/release.yml` runs on tags `v*` (or manually with a tag) on `macos-latest` (Apple
silicon) and creates a **draft** release with the artifacts. Repository secrets:

| secret | value |
|---|---|
| `APPLE_CERTIFICATE` | `base64 -i DeveloperID.p12` — export "Developer ID Application" cert **with its private key** from Keychain Access |
| `APPLE_CERTIFICATE_PASSWORD` | the .p12 export password |
| `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_APP_PASSWORD` | notarization (app-specific password) |
| `TAURI_SIGNING_PRIVATE_KEY` | contents of `~/.config/cloudleaf/updater.key` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | its password (empty if none) |

The workflow imports the certificate into a temporary keychain that is deleted at the end.

## Auto-update

* Plugin: `tauri-plugin-updater`; config in `tauri.conf.json → plugins.updater` (endpoint + **public**
  key; the same public key is in `desktop/src-tauri/updater.pub`).
* The app checks once at launch (release builds) and from **Cloudleaf → Check for Updates…** /
  Settings → General. It shows the version and notes, downloads the archive, verifies the minisign
  signature against the built-in public key, replaces the app and restarts (the local server and the
  compile runner are stopped first).
* Updates are also code-signed + notarized (the archive contains the stapled app), so Gatekeeper accepts them.

### Updater key — keep it safe

* Private key: `~/.config/cloudleaf/updater.key` (mode 600, outside the repo; generated with
  `npx tauri signer generate -w ~/.config/cloudleaf/updater.key`; add `-p` to protect it with a password.
  Changing the key later means shipping a new public key, see below).
* **Back it up** (password manager / encrypted backup) and put it in the `TAURI_SIGNING_PRIVATE_KEY` secret.
  If it is lost, installed apps can no longer be updated automatically: ship a release with a new public
  key and ask users to download that one DMG manually.
* Never commit it; only `updater.pub` / `plugins.updater.pubkey` are public.

## Checks before publishing

```sh
codesign --verify --deep --strict --verbose=2 Cloudleaf.app
codesign -d --entitlements - Cloudleaf.app/Contents/MacOS/workerd      # allow-jit only
spctl -a -vv -t exec Cloudleaf.app                                     # "accepted, source=Notarized Developer ID"
spctl -a -vv -t open --context context:primary-signature Cloudleaf_*.dmg
xcrun stapler validate Cloudleaf_*.dmg
```

Then on a clean user account (or `HOME=$(mktemp -d) Cloudleaf.app/Contents/MacOS/cloudleaf-desktop`):
first-run wizard appears, "Only on this Mac" starts the built-in server, the project list opens, a project
compiles once TeX Live is installed.

## Limits

* Apple silicon only (`aarch64`): the bundled `workerd` comes from the `@cloudflare/workerd-darwin-arm64`
  package. An Intel/universal build needs the x64 workerd and a `lipo`'d app.
* The app is large (~450 MB installed, DMG ≈ the compressed size printed by `release.sh`) because it
  carries the whole frontend (incl. spell-check dictionaries) and workerd.
