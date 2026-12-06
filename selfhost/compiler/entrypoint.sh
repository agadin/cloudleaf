#!/bin/bash
# Self-hosting entrypoint of the compile container (same image as Cloudflare's: compiler/Dockerfile).
# Mounted by selfhost/docker-compose.yml; the image itself is unchanged.
#
# On Cloudflare the compile container is reachable only from its Durable Object. In a compose stack it is
# a network service, so nginx here only answers requests that carry the shared secret
# (header x-cloudleaf-compile-token = COMPILE_TOKEN, sent by the web container's CompilerDO).
# The secret is removed from the environment before clsi starts (with shell-escape on, TeX can read the
# environment). It is not a boundary against the documents being compiled: they run as the same user
# as nginx (see docs/SELF_HOSTING.md, "Security notes").
#
# Otherwise identical to compiler/rootfs/entrypoint.sh: nginx (:8080), the aux-cache agent and clsi,
# exiting as soon as one of them dies so Docker restarts the container.
set -euo pipefail

token="${COMPILE_TOKEN:-}"
unset COMPILE_TOKEN
if ! [[ "$token" =~ ^[A-Za-z0-9_-]{32,256}$ ]]; then
  echo "COMPILE_TOKEN must be 32-256 characters of A-Z a-z 0-9 _ - (the same value as for the cloudleaf service)" >&2
  exit 64
fi

mkdir -p /data/compiles /data/output /data/cache /data/uploads /tmp/nginx "$HOME"
conf=/tmp/nginx/cloudleaf-selfhost.conf
(
  umask 077
  sed "s|^\(\s*\)server_name _;|\1server_name _;\n\1if (\$http_x_cloudleaf_compile_token != \"$token\") { return 403; }|" \
    /etc/cloudleaf/nginx.conf > "$conf"
)
grep -q 'http_x_cloudleaf_compile_token' "$conf" || { echo "could not add the token check to the nginx config" >&2; exit 1; }

nginx -c "$conf" -g 'daemon off;' &
node /opt/cloudleaf/agent.mjs &
(cd /overleaf/services/clsi && exec node app.js) &

trap 'kill -TERM $(jobs -p) 2>/dev/null; wait; exit 0' TERM INT
wait -n
code=$?
echo "a compile-container process exited (code $code); shutting down" >&2
kill -TERM $(jobs -p) 2>/dev/null || true
exit "$code"
