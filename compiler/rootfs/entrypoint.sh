#!/bin/bash
# Cloudleaf compile container entrypoint (runs as the unprivileged `node` user under tini).
# Starts nginx (:8080), the aux-cache agent (127.0.0.1:3020) and clsi (127.0.0.1:3013);
# exits as soon as any of them dies so the platform restarts the container.
set -euo pipefail
mkdir -p /data/compiles /data/output /data/cache /data/uploads /tmp/nginx "$HOME"

nginx -c /etc/cloudleaf/nginx.conf -g 'daemon off;' &
node /opt/cloudleaf/agent.mjs &
(cd /overleaf/services/clsi && exec node app.js) &

trap 'kill -TERM $(jobs -p) 2>/dev/null; wait; exit 0' TERM INT
wait -n
code=$?
echo "a compile-container process exited (code $code); shutting down" >&2
kill -TERM $(jobs -p) 2>/dev/null || true
exit "$code"
