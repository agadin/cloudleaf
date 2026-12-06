#!/usr/bin/env bash
# Reproduces the numbers in compiler/RESULTS.md against a locally built image.
#   docker build --platform linux/amd64 -f compiler/Dockerfile -t cloudleaf-compiler:dev .
#   compiler/scripts/measure.sh [image]
set -euo pipefail
cd "$(dirname "$0")/../.."
IMAGE=${1:-cloudleaf-compiler:dev}
OUT=${OUT:-$(mktemp -d)}
DRIVE="node compiler/scripts/drive-clsi.mjs"
FINAL=0000000000000000000000b2
pick='"(label|status|error|wallSeconds|latexRuns|isInitialCompile|compile|memoryPeakMiB|pdfBytes)"'

fresh() {
  docker rm -f clsi-test >/dev/null 2>&1 || true
  local t0=$(date +%s.%N)
  docker run -d --name clsi-test --platform linux/amd64 --memory 3g --cpus 2 -p 8080:8080 \
    --add-host host.docker.internal:host-gateway "$IMAGE" >/dev/null
  until curl -sf localhost:8080/health >/dev/null; do sleep 0.2; done
  echo "container healthy after $(echo "$(date +%s.%N) - $t0" | bc)s"
}
# docker stats (RSS without page cache) sampled every second while a command runs
with_stats() {
  (while true; do docker stats --no-stream --format '{{.MemUsage}}' clsi-test 2>/dev/null | cut -d/ -f1; sleep 1; done) >"$OUT/stats" &
  local sp=$!
  "$@" | grep -E "$pick" || true
  kill $sp
  echo "  docker-stats peak: $(sort -h "$OUT/stats" | tail -1)"
}

echo "== image"; docker image inspect "$IMAGE" --format 'content size: {{.Size}} bytes'
fresh
echo "== small sample pdflatex (cold)"; with_stats $DRIVE compile samples/sample-small 0000000000000000000000a1 pdflatex --label qp2-cold
fresh
echo "== large sample xelatex (cold, fresh container)"; with_stats $DRIVE compile samples/sample-large $FINAL xelatex --label final-cold
echo "== large sample warm, full sync, no changes"; with_stats $DRIVE compile samples/sample-large $FINAL xelatex --label final-warm-full
echo "== large sample warm, incremental"; with_stats $DRIVE compile samples/sample-large $FINAL xelatex --sync incremental --label final-warm-incr
$DRIVE aux-save $FINAL "$OUT/aux.tar"
fresh
echo "== large sample fresh container + aux restore"; $DRIVE aux-restore $FINAL "$OUT/aux.tar"
with_stats $DRIVE compile samples/sample-large $FINAL xelatex --label final-fresh-aux
fresh
echo "== synctex after wake (aux restore only, no compile)"; $DRIVE aux-restore $FINAL "$OUT/aux.tar"
$DRIVE sync-code $FINAL main.tex 70
echo "== timeout patch (infinite loop, 15 s)"; $DRIVE compile compiler/scripts/fixtures/loop 0000000000000000000000c3 pdflatex --timeout 15 --label loop | grep -E "$pick" || true
docker exec clsi-test sh -c 'n=$(ps -eo comm | grep -cE "latex|latexmk|^tex$"); echo "TeX processes left: $n"'
echo "== shell escape + minted"; $DRIVE compile compiler/scripts/fixtures/minted 0000000000000000000000d4 pdflatex --label minted | grep -E "$pick|probe|_minted" || true
docker exec clsi-test sh -c 'cat /data/compiles/0000000000000000000000d4/shell-escape-probe.txt'
