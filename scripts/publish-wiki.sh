#!/usr/bin/env bash
# Publishes wiki/*.md to the GitHub wiki of the Cloudleaf repository.
#
#   WIKI_AUTHOR="Name <email>" scripts/publish-wiki.sh          # clone, replace, commit, show the diff (no push)
#   WIKI_AUTHOR="Name <email>" scripts/publish-wiki.sh --push   # ... and push to the wiki
#
# The wiki must have been created once on GitHub (Wiki tab -> "Create the first page") before it can be cloned.
# WIKI_REPO overrides the wiki remote (default https://github.com/agadin/cloudleaf.wiki.git).
set -euo pipefail

usage() {
  echo "usage: WIKI_AUTHOR=\"Name <email>\" $0 [--push]" >&2
  exit 2
}

push=0
for arg in "$@"; do
  case "$arg" in
    --push) push=1 ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $arg" >&2; usage ;;
  esac
done

author="${WIKI_AUTHOR:-}"
if [[ -z "$author" ]]; then
  echo "error: set WIKI_AUTHOR to the commit identity, e.g. WIKI_AUTHOR=\"Jane Doe <jane@example.com>\"" >&2
  exit 2
fi
author_re='^([^<>]*[^<>[:space:]])[[:space:]]+<([^<>[:space:]]+@[^<>[:space:]]+)>$'
if [[ ! "$author" =~ $author_re ]]; then
  echo "error: WIKI_AUTHOR must look like \"Name <email>\"" >&2
  exit 2
fi
author_name="${BASH_REMATCH[1]}"
author_email="${BASH_REMATCH[2]}"

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
wiki_src="$repo_root/wiki"
wiki_repo="${WIKI_REPO:-https://github.com/agadin/cloudleaf.wiki.git}"

shopt -s nullglob
pages=("$wiki_src"/*.md)
shopt -u nullglob
if (( ${#pages[@]} == 0 )); then
  echo "error: no Markdown files in $wiki_src" >&2
  exit 1
fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/cloudleaf-wiki.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

echo "Cloning $wiki_repo"
git clone --quiet "$wiki_repo" "$tmp/wiki"
cd "$tmp/wiki"

# Replace the wiki's contents with wiki/*.md (keeps only .git).
find . -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
cp "${pages[@]}" .

git add -A
if git diff --cached --quiet; then
  echo "The wiki is already up to date."
  exit 0
fi

src_rev="$(git -C "$repo_root" rev-parse --short HEAD 2>/dev/null || echo unknown)"
utc_date="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
GIT_AUTHOR_NAME="$author_name" GIT_AUTHOR_EMAIL="$author_email" GIT_AUTHOR_DATE="$utc_date" \
GIT_COMMITTER_NAME="$author_name" GIT_COMMITTER_EMAIL="$author_email" GIT_COMMITTER_DATE="$utc_date" \
  git -c commit.gpgsign=false commit --quiet -m "Update wiki from cloudleaf@$src_rev"

if (( push )); then
  git push --quiet origin HEAD
  echo "Pushed the wiki ($(git rev-parse --short HEAD))."
else
  git --no-pager show --stat --patch HEAD
  echo
  echo "Not pushed. Run again with --push to publish."
fi
