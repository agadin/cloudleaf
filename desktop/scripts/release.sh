#!/usr/bin/env bash
# Cloudleaf for macOS — release build:
#   server kit → tauri build → Developer ID signing (hardened runtime) → verify → notarize + staple app
#   → DMG (signed, notarized, stapled) → updater archive + minisign signature → latest.json → SHA256SUMS
#
# Usage:  desktop/scripts/release.sh [--no-notarize] [--skip-build] [--out DIR]
#
# Local (owner's Mac): signing identity from the login keychain, notarization with the keychain profile
#   `cloudleaf-notary` (one-time: see docs/RELEASING.md), updater key ~/.config/cloudleaf/updater.key.
# CI (.github/workflows/release.yml): APPLE_SIGNING_IDENTITY (+ a temporary keychain holding the .p12),
#   APPLE_ID / APPLE_TEAM_ID / APPLE_APP_PASSWORD for notarytool, TAURI_SIGNING_PRIVATE_KEY[_PASSWORD].
#
# Environment overrides:
#   APPLE_SIGNING_IDENTITY   codesign identity (default: the first "Developer ID Application" in the keychain)
#   NOTARY_PROFILE           notarytool keychain profile (default cloudleaf-notary)
#   UPDATER_KEY              updater private key file (default ~/.config/cloudleaf/updater.key)
#   RELEASE_REPO             GitHub repo the updater downloads from (default: Cargo.toml `repository`)
#   RELEASE_NOTES            text for latest.json `notes`
set -euo pipefail

DESKTOP="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(dirname "$DESKTOP")"
OUT="$DESKTOP/target/release-artifacts"
NOTARIZE=1
BUILD=1
while [ $# -gt 0 ]; do
  case "$1" in
    --no-notarize) NOTARIZE=0 ;;
    --skip-build) BUILD=0 ;;
    --out) OUT="$2"; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

CONF="$DESKTOP/src-tauri/tauri.conf.json"
json() { node -e "const c=require(process.argv[1]);console.log($1)" "$CONF"; }
NAME="$(json 'c.productName')"
VERSION="$(json 'c.version')"
BUNDLE_ID="$(json 'c.identifier')"
ARCH="$(uname -m | sed 's/arm64/aarch64/')"
RELEASE_REPO="${RELEASE_REPO:-$(sed -n 's/^repository *= *"https:\/\/github.com\/\(.*\)"/\1/p' "$DESKTOP/src-tauri/Cargo.toml")}"
NOTARY_PROFILE="${NOTARY_PROFILE:-cloudleaf-notary}"
UPDATER_KEY="${UPDATER_KEY:-$HOME/.config/cloudleaf/updater.key}"
ENT_WORKERD="$DESKTOP/src-tauri/entitlements/workerd.plist"
APP="$OUT/$NAME.app"
DMG="$OUT/${NAME}_${VERSION}_${ARCH}.dmg"
TARBALL="$OUT/${NAME}_${VERSION}_${ARCH}.app.tar.gz"

[ "$(uname -s)" = Darwin ] || die "macOS only"
IDENTITY="${APPLE_SIGNING_IDENTITY:-$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: .*\)"/\1/p' | head -1)}"
[ -n "$IDENTITY" ] || die "no 'Developer ID Application' signing identity in the keychain (security find-identity -v -p codesigning)"
echo "$NAME $VERSION ($BUNDLE_ID, $ARCH) — signing as: $IDENTITY"

# ---------------------------------------------------------------- notarization credentials
notary_args=()
if [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_APP_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
  notary_args=(--apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_APP_PASSWORD")
elif xcrun notarytool history --keychain-profile "$NOTARY_PROFILE" >/dev/null 2>&1; then
  notary_args=(--keychain-profile "$NOTARY_PROFILE")
fi
if [ "$NOTARIZE" = 1 ] && [ ${#notary_args[@]} -eq 0 ]; then
  TEAM="$(printf '%s' "$IDENTITY" | sed -n 's/.*(\([A-Z0-9]*\))$/\1/p')"
  cat <<EOF

The notarization profile "$NOTARY_PROFILE" is not in your keychain yet. Create it ONCE (you will be asked
for an app-specific password from https://account.apple.com → Sign-In and Security → App-Specific Passwords):

    xcrun notarytool store-credentials $NOTARY_PROFILE --apple-id <your Apple ID email> --team-id ${TEAM:-<team id>}

Then run this script again. Continuing now with a signed but NOT notarized build (artifacts are marked
-unnotarized and no updater feed is produced).
EOF
  NOTARIZE=0
  UNNOTARIZED=1
fi

# ---------------------------------------------------------------- build
mkdir -p "$OUT"
if [ "$BUILD" = 1 ]; then
  [ -f "$REPO/frontend/dist/manifest.json" ] || die "frontend/dist missing — build it first: frontend/scripts/locked-build.sh"
  [ -d "$REPO/node_modules/wrangler" ] || die "run npm ci in $REPO first"
  [ -d "$DESKTOP/node_modules/@tauri-apps/cli" ] || die "run npm ci in $DESKTOP first"
  say "server kit"
  node "$DESKTOP/scripts/build-server-kit.mjs" "$REPO" "$OUT/server-kit"
  say "tauri build (app bundle)"
  (cd "$DESKTOP" && npx tauri build --bundles app)
fi
BUILT="$DESKTOP/target/release/bundle/macos/$NAME.app"
[ -d "$BUILT" ] || die "$BUILT missing (run without --skip-build)"
[ -f "$OUT/server-kit/kit.json" ] || die "$OUT/server-kit missing (run without --skip-build)"

say "assemble $APP"
rm -rf "$APP"
ditto "$BUILT" "$APP"
ditto "$OUT/server-kit/bin/workerd" "$APP/Contents/MacOS/workerd"
mkdir -p "$APP/Contents/Resources/server-kit"
for f in "$OUT/server-kit"/*; do
  [ "$(basename "$f")" = bin ] || ditto "$f" "$APP/Contents/Resources/server-kit/$(basename "$f")"
done
xattr -cr "$APP"

# ---------------------------------------------------------------- sign (inside out)
say "codesign"
sign() { codesign --force --timestamp --options runtime --sign "$IDENTITY" "$@"; }
sign --entitlements "$ENT_WORKERD" "$APP/Contents/MacOS/workerd"
# any other Mach-O inside the bundle (none expected besides the main binary)
while IFS= read -r f; do
  case "$f" in "$APP/Contents/MacOS/workerd"|"$APP/Contents/MacOS/$NAME"|*cloudleaf-desktop) continue ;; esac
  if file -b "$f" | grep -q 'Mach-O'; then echo "  nested binary: $f"; sign "$f"; fi
done < <(find "$APP/Contents" -type f -perm -u+x)
sign "$APP"   # the app itself: hardened runtime, no entitlements needed

say "verify signature"
codesign --verify --deep --strict --verbose=2 "$APP"
codesign -d --entitlements - "$APP/Contents/MacOS/workerd" 2>/dev/null | grep -q allow-jit || die "workerd lost its JIT entitlement"
spctl -a -vv -t exec "$APP" 2>&1 || echo "(spctl rejects the app until it is notarized — expected at this point)"

# ---------------------------------------------------------------- notarize the app
notarize() { xcrun notarytool submit "$1" "${notary_args[@]}" --wait --timeout 60m; }
if [ "$NOTARIZE" = 1 ]; then
  say "notarize app"
  ZIP="$OUT/${NAME}_notarize.zip"
  ditto -c -k --keepParent "$APP" "$ZIP"
  notarize "$ZIP"
  rm -f "$ZIP"
  xcrun stapler staple "$APP"
  spctl -a -vv -t exec "$APP"
fi

# ---------------------------------------------------------------- DMG
say "dmg"
[ "${UNNOTARIZED:-0}" = 1 ] && DMG="${DMG%.dmg}-unnotarized.dmg"
STAGE="$OUT/dmg-stage"
rm -rf "$STAGE" "$DMG"
mkdir -p "$STAGE"
ditto "$APP" "$STAGE/$NAME.app"
ln -s /Applications "$STAGE/Applications"
hdiutil create -volname "$NAME" -srcfolder "$STAGE" -fs HFS+ -format ULMO -ov "$DMG" >/dev/null
rm -rf "$STAGE"
codesign --force --timestamp --sign "$IDENTITY" "$DMG"
if [ "$NOTARIZE" = 1 ]; then
  say "notarize dmg"
  notarize "$DMG"
  xcrun stapler staple "$DMG"
  spctl -a -vv -t open --context context:primary-signature "$DMG"
fi

# ---------------------------------------------------------------- updater archive + feed
if [ "$NOTARIZE" = 1 ]; then
  say "updater archive"
  rm -f "$TARBALL" "$TARBALL.sig"
  COPYFILE_DISABLE=1 tar -C "$OUT" -czf "$TARBALL" "$NAME.app"
  if [ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
    (cd "$DESKTOP" && npx tauri signer sign "$TARBALL" >/dev/null)
  else
    [ -f "$UPDATER_KEY" ] || die "updater key $UPDATER_KEY missing (see docs/RELEASING.md → Updater key)"
    (cd "$DESKTOP" && TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" npx tauri signer sign -f "$UPDATER_KEY" "$TARBALL" >/dev/null)
  fi
  [ -f "$TARBALL.sig" ] || die "updater signature missing"
  TAG="v$VERSION"
  node -e '
    const [version, sigFile, url, notes, out] = process.argv.slice(1)
    const fs = require("fs")
    const feed = { version, notes, pub_date: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      platforms: { "darwin-aarch64": { signature: fs.readFileSync(sigFile, "utf8").trim(), url } } }
    fs.writeFileSync(out, JSON.stringify(feed, null, 2) + "\n")
  ' "$VERSION" "$TARBALL.sig" "https://github.com/$RELEASE_REPO/releases/download/$TAG/$(basename "$TARBALL")" \
    "${RELEASE_NOTES:-See https://github.com/$RELEASE_REPO/blob/main/CHANGELOG.md}" "$OUT/latest.json"
fi

# ---------------------------------------------------------------- checksums
say "checksums"
(cd "$OUT" && shasum -a 256 $(ls ./*.dmg ./*.app.tar.gz ./*.sig ./latest.json 2>/dev/null | sed 's|^\./||') > SHA256SUMS && cat SHA256SUMS)

say "done → $OUT"
if [ "${UNNOTARIZED:-0}" = 1 ]; then
  echo "Signed but NOT notarized. Create the notarization profile (command above) and re-run:"
  echo "    desktop/scripts/release.sh --skip-build"
  exit 3
fi
echo "Upload to the GitHub release $RELEASE_REPO@v$VERSION: $(basename "$DMG"), $(basename "$TARBALL"), $(basename "$TARBALL").sig, latest.json, SHA256SUMS"
