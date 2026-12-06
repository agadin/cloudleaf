#!/bin/bash
# Serialises frontend builds between concurrent builds (mkdir is atomic).
LOCK="${CLOUDLEAF_BUILD_LOCK:-${TMPDIR:-/tmp}/cloudleaf-frontend-build.lock}"
for i in $(seq 1 360); do mkdir "$LOCK" 2>/dev/null && break; sleep 5; done
trap 'rmdir "$LOCK"' EXIT
cd "$(dirname "$0")/.." && yarn build "$@"
