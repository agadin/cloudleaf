# syntax=docker/dockerfile:1.7
# Cloudleaf web/collaboration server for self-hosting (no Cloudflare account): the production Worker run by
# workerd, with D1 (SQLite), R2 (files) and Durable Objects (live editing, history) stored under /data.
# Compiles go to the separate compile container (compiler/Dockerfile); see selfhost/docker-compose.yml
# and docs/SELF_HOSTING.md.
#
# Build context = repository root (filtered by selfhost/Dockerfile.dockerignore):
#   docker build -f selfhost/Dockerfile -t cloudleaf-selfhost .
# Native on linux/amd64 and linux/arm64 (workerd ships both).
#
# FRONTEND=build (default) builds the editor frontend from source (needs ~6 GB RAM and ~10-20 minutes).
# FRONTEND=prebuilt takes an existing frontend/dist from the build context instead (developer shortcut).

ARG NODE_IMAGE=node:24.23.0-bookworm-slim
ARG NODE_BUILD_IMAGE=node:24.23.0-bookworm
ARG FRONTEND=build

############ 1. frontend (Overleaf React editor, vendored) ############
FROM ${NODE_BUILD_IMAGE} AS frontend-build
ENV COREPACK_HOME=/opt/corepack
RUN corepack enable && corepack install -g yarn@4.18.0
WORKDIR /src/frontend
COPY frontend/ ./
RUN rm -rf dist
RUN --mount=type=cache,target=/root/.yarn/berry/cache,id=cloudleaf-frontend-yarn \
    yarn install --immutable
ENV NODE_OPTIONS=--max-old-space-size=6144
RUN yarn build

FROM ${NODE_IMAGE} AS frontend-prebuilt
COPY frontend/dist /src/frontend/dist
RUN test -f /src/frontend/dist/manifest.json || (echo "FRONTEND=prebuilt needs frontend/dist (cd frontend && yarn build)" >&2; exit 1)

# any other value than build/prebuilt fails here ("frontend-x: not found")
FROM frontend-${FRONTEND} AS frontend

############ 2. server kit: Worker bundle + workerd config + seed database (selfhost/scripts/build-kit.mjs) ############
FROM ${NODE_IMAGE} AS kit
# workerd refuses to start without system CA certificates
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/cloudleaf-src
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm,id=cloudleaf-npm \
    npm ci --no-audit --no-fund
COPY tsconfig.json wrangler.example.jsonc ./
COPY worker worker
COPY frontend/libraries frontend/libraries
COPY frontend/cloudleaf-modules frontend/cloudleaf-modules
COPY desktop/local-server/gen-config.mjs desktop/local-server/gen-config.mjs
COPY selfhost selfhost
COPY --from=frontend /src/frontend/dist /tmp/frontend-dist
# the vendored Overleaf libraries the Worker imports (normally linked by yarn in frontend/)
RUN mkdir -p frontend/node_modules/@overleaf \
 && ln -s ../../libraries/o-error frontend/node_modules/@overleaf/o-error \
 && node selfhost/scripts/build-kit.mjs --repo . --out /opt/cloudleaf --data /data --assets /tmp/frontend-dist --port 8080 \
 && /opt/cloudleaf/bin/workerd --version

############ 3. runtime: Node (launcher + migrations only) + workerd ############
FROM ${NODE_IMAGE}
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data && chown node:node /data
COPY --from=kit /opt/cloudleaf /opt/cloudleaf
ENV NODE_ENV=production NODE_NO_WARNINGS=1
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/opt/cloudleaf/start.mjs"]
