#!/usr/bin/env bash
# Produces a clean, publishable Cloudleaf source tree from a development checkout:
#   * copies the working tree's files (tracked + new, minus .gitignore'd), excluding maintainer notes,
#     local deployment config, research checkouts and build output;
#   * creates a fresh git history with ONE commit;
#   * runs a leak scan over the result and fails if it finds account ids, Access settings, personal
#     emails, tokens or private keys.
#
# Usage:
#   scripts/export-public.sh <target-dir> [--force] [--no-commit]
# Environment:
#   EXPORT_AUTHOR   "Name <email>" used as both author and committer,
#                   default "Cloudleaf contributors <cloudleaf@users.noreply.github.com>"
#   EXPORT_DATE     commit date (any format git accepts), default: now, in UTC (+0000)
#   EXPORT_MESSAGE  commit message, default "Cloudleaf <version>"
#   LEAK_EXTRA      extra regexes (one per line) that must not appear
#   LEAK_PATTERNS_FILE  private patterns (default docs/internal/leak-patterns.txt)
#   ALLOW_DEMO_DOMAIN=1  skip patterns marked DEMO in that file (e.g. a demo hostname in README)
#
#   scripts/export-public.sh --scan-only <dir>   # just run the leak scan on a directory
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
TARGET=""
FORCE=0
COMMIT=1
SCAN_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1 ;;
    --no-commit) COMMIT=0 ;;
    --scan-only) SCAN_ONLY=1 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) TARGET="$1" ;;
  esac
  shift
done
[ -n "$TARGET" ] || { echo "usage: $0 <target-dir> [--force] [--no-commit]" >&2; exit 2; }

# ------------------------------------------------------------------------------------------ what is private
# Paths (regex on the repo-relative path) that are never exported.
EXCLUDE_RE='^(docs/internal/|docs/CONTRACTS\.md$|docs/GOAL\.md$|samples/|upstream/|\.wrangler/|\.dev\.vars|\.env|wrangler\.jsonc$|wrangler\.local\.jsonc$|frontend/web/\.cache/|desktop/e2e/(out|work|scratch|tmp)/|tests/e2e/(out|results|screenshots)/|\.claude/|.*\.(p12|pfx|key|pem|mobileprovision)$)|(^|/)(node_modules|dist|target|\.DS_Store)(/|$)'

# Patterns that must not appear anywhere in the exported tree (case-insensitive extended regex).
# Generic secret shapes live here; the maintainer's own identifiers (account id, D1 id, Access AUD and team
# domain, personal emails, demo hostname…) are kept OUT of the public tree in a private patterns file:
#   LEAK_PATTERNS_FILE (default docs/internal/leak-patterns.txt — excluded from the export), one regex per line.
LEAKS=(
  'github_pat_[A-Za-z0-9_]{30,}'                           # GitHub fine-grained token
  'gh[pousr]_[A-Za-z0-9]{30,}'                             # GitHub classic tokens
  'eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}'   # JWT
  '-----BEGIN ([A-Z]+ )?PRIVATE KEY-----'                  # PEM private keys
  '(rsign|minisign) encrypted secret[ ]key'                # Tauri updater private key
  'AKIA[0-9A-Z]{16}'                                       # AWS access key
  'xox[baprs]-[A-Za-z0-9-]{10,}'                           # Slack token
  'sk-[A-Za-z0-9]{32,}'                                    # API keys of the OpenAI/Anthropic shape
)
PATTERNS_FILE="${LEAK_PATTERNS_FILE:-$REPO/docs/internal/leak-patterns.txt}"
if [ -f "$PATTERNS_FILE" ]; then
  while IFS= read -r l; do
    l="${l%%#*}"; l="$(sed 's/[[:space:]]*$//' <<<"$l")"
    [ -z "$l" ] && continue
    [ "${ALLOW_DEMO_DOMAIN:-0}" = 1 ] && [[ "$l" == *DEMO* ]] && continue
    LEAKS+=("${l% DEMO}")
  done < "$PATTERNS_FILE"
else
  echo "warning: no private patterns file ($PATTERNS_FILE): scanning for generic secrets only" >&2
fi
if [ -n "${LEAK_EXTRA:-}" ]; then while IFS= read -r l; do [ -n "$l" ] && LEAKS+=("$l"); done <<<"$LEAK_EXTRA"; fi
# Test fixtures that look like secrets on purpose: "<path regex>|<pattern regex>" (both must match).
ALLOW=(
  '^worker/test/.*|eyJ|github_pat'           # unit tests use throwaway JWTs (test keys) and fake PATs
)

scan() {
  local dir="$1" hits=0 pat line path allowed a
  echo "leak scan: $dir"
  for pat in "${LEAKS[@]}"; do
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      path="${line#"$dir"/}"; path="${path%%:*}"
      allowed=0
      for a in "${ALLOW[@]}"; do
        if [[ "$path" =~ ${a%%|*} ]] && grep -Eq "${a#*|}" <<<"$pat"; then allowed=1; fi
      done
      [ "$allowed" = 1 ] && continue
      echo "  LEAK [$pat] $(cut -c1-200 <<<"${line#"$dir"/}")"
      hits=$((hits + 1))
    done < <(grep -rEaion --exclude-dir=.git --exclude-dir=node_modules -e "$pat" "$dir" 2>/dev/null | sed 's/:[^:]*$/:…/' || true)
  done
  # secret-looking files by name
  while IFS= read -r f; do
    echo "  LEAK [file] ${f#"$dir"/}"; hits=$((hits + 1))
  done < <(find "$dir" -path "$dir/.git" -prune -o -path '*/node_modules' -prune -o -type f \( -name '*.p12' -o -name '*.pfx' -o -name '*.pem' -o -name '*.key' -o -name '.dev.vars*' -o -name '.env' -o \( -name '.env.*' ! -name '.env.example' \) -o -path "$dir/wrangler.jsonc" -o -name 'wrangler.local.jsonc' \) -print)
  if [ "$hits" -gt 0 ]; then
    echo "leak scan FAILED: $hits finding(s)"
    return 1
  fi
  echo "leak scan passed (${#LEAKS[@]} patterns + secret file names, 0 findings)"
}

if [ "$SCAN_ONLY" = 1 ]; then scan "$(cd "$TARGET" && pwd)"; exit; fi

# ------------------------------------------------------------------------------------------ copy
if [ -e "$TARGET" ] && [ -n "$(ls -A "$TARGET" 2>/dev/null)" ]; then
  [ "$FORCE" = 1 ] || { echo "$TARGET is not empty (use --force to replace it)" >&2; exit 1; }
  rm -rf "$TARGET"
fi
mkdir -p "$TARGET"
TARGET="$(cd "$TARGET" && pwd)"
case "$TARGET/" in "$REPO/"*) echo "target must be outside the repo" >&2; exit 1 ;; esac

LIST="$(mktemp)"
trap 'rm -f "$LIST"' EXIT
(cd "$REPO" && git ls-files -co --exclude-standard -z | tr '\0' '\n' | sort -u | while IFS= read -r f; do
  [ -f "$f" ] || [ -L "$f" ] || continue          # tracked but deleted/moved in the working tree
  [[ "$f" =~ $EXCLUDE_RE ]] && continue
  printf '%s\n' "$f"
done) > "$LIST"
echo "exporting $(wc -l < "$LIST" | tr -d ' ') files → $TARGET"
rsync -a --files-from="$LIST" "$REPO/" "$TARGET/"

# ------------------------------------------------------------------------------------------ scan, then commit
scan "$TARGET"

if [ "$COMMIT" = 1 ]; then
  AUTHOR="${EXPORT_AUTHOR:-Cloudleaf contributors <cloudleaf@users.noreply.github.com>}"
  NAME="${AUTHOR% <*}"; EMAIL="${AUTHOR##*<}"; EMAIL="${EMAIL%>}"
  DATE="${EXPORT_DATE:-$(date -u +%s) +0000}"   # UTC: no local timezone offset in the public history
  VERSION="$(node -p "require('$TARGET/desktop/src-tauri/tauri.conf.json').version" 2>/dev/null || echo 0.0.0)"
  (
    cd "$TARGET"
    git init -q -b main
    git add -A
    GIT_AUTHOR_NAME="$NAME" GIT_AUTHOR_EMAIL="$EMAIL" GIT_COMMITTER_NAME="$NAME" GIT_COMMITTER_EMAIL="$EMAIL" \
      GIT_AUTHOR_DATE="$DATE" GIT_COMMITTER_DATE="$DATE" TZ=UTC \
      git -c commit.gpgsign=false commit -q -m "${EXPORT_MESSAGE:-Cloudleaf $VERSION}"
    echo "committed: $(git log --format='%h %an <%ae> / %cn <%ce> %ad — %s' --date=iso -1) ($(git ls-files | wc -l | tr -d ' ') files)"
  )
fi
echo "done. Next: review, then (maintainer) push to the public repository."
