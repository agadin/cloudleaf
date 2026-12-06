# Cloudleaf compile container: TeX Live 2025 (full, no docs/src) + Liberation/URW fonts
# (+ Microsoft core fonts only when INCLUDE_MS_FONTS=1) + Overleaf clsi (LocalCommandRunner,
# patched) + nginx on :8080.
#
# Build context = repository root (see compiler/Dockerfile.dockerignore):
#   docker build --platform linux/amd64 -f compiler/Dockerfile -t cloudleaf-compiler .
#
# INCLUDE_MS_FONTS (default 0): the Microsoft core fonts' EULA allows an end user to download and
# install them, but not redistribution. Any image that is published or shared MUST be built with 0.
# A private deployment opts in with `--build-arg INCLUDE_MS_FONTS=1`, or in wrangler config:
#   "containers": [{ ..., "image_vars": { "INCLUDE_MS_FONTS": "1" } }]
# With 0, Arial / Times New Roman / Courier New resolve to the metric-compatible Liberation fonts
# (compiler/rootfs/fonts/fontspec.cfg); other MS fonts (Georgia, Verdana, ...) fail as on any TeX
# install without them. See docs/LICENSING.md.

ARG TL_IMAGE=texlive/texlive:TL2025-historic
ARG NODE_IMAGE=node:24.23.0-bookworm-slim
ARG UPSTREAM=upstream/overleaf-cep
ARG INCLUDE_MS_FONTS=0

############ 1. TeX Live 2025 (Island of TeX historic image: scheme-full, docs/src already excluded) ############
FROM --platform=linux/amd64 ${TL_IMAGE} AS texlive
# Strip what clsi never needs (man/info pages, remaining doc stubs, source, tlpkg backups).
RUN rm -rf /usr/local/texlive/2025/texmf-dist/doc /usr/local/texlive/2025/texmf-dist/source \
           /usr/local/texlive/2025/tlpkg/backups /usr/local/texlive/2025/readme-* \
           /usr/local/texlive/2025/index.html /usr/local/texlive/2025/doc.html \
 # unrestricted shell escape (single trusted user; minted, svg, gnuplottex, ...)
 && printf '\n%% Cloudleaf\nshell_escape = t\n' >> /usr/local/texlive/2025/texmf.cnf \
 # rebuild all formats: the image's xelatex.fmt is rejected by its xetex binary, which made every
 # cold xelatex compile rebuild the format (and latexmk then forced an extra pass)
 && fmtutil-sys --all >/tmp/fmtutil.log 2>&1 || (tail -50 /tmp/fmtutil.log; exit 1)

############ 2. clsi (standalone yarn workspace focus) ############
FROM --platform=linux/amd64 ${NODE_IMAGE} AS clsi-build
ARG UPSTREAM
RUN apt-get update && apt-get install -y --no-install-recommends patch ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /overleaf
ENV COREPACK_HOME=/opt/corepack
RUN corepack enable && corepack install -g yarn@4.18.0
# The build context only contains the clsi closure (compiler/Dockerfile.dockerignore):
# every libraries/* workspace, every services/*/package.json (so the lockfile resolves) and services/clsi.
COPY ${UPSTREAM}/package.json ${UPSTREAM}/yarn.lock ${UPSTREAM}/.yarnrc.yml ./
COPY ${UPSTREAM}/.yarn/patches .yarn/patches
COPY ${UPSTREAM}/libraries libraries
COPY ${UPSTREAM}/services services
# Plain node_modules (no PnP => no NODE_OPTIONS leaking into TeX child processes).
# Lifecycle scripts of third-party packages are disabled; clsi needs no native builds.
ENV YARN_NODE_LINKER=node-modules YARN_ENABLE_SCRIPTS=false YARN_ENABLE_GLOBAL_CACHE=false \
    YARN_ENABLE_TELEMETRY=false YARN_ENABLE_IMMUTABLE_INSTALLS=false
RUN --mount=type=cache,target=/root/.yarn/berry/cache,id=cloudleaf-clsi-yarn \
    yarn workspaces focus @overleaf/clsi --production
COPY compiler/patches /tmp/patches
RUN for p in /tmp/patches/*.patch; do echo "applying $p"; patch -p1 --forward < "$p"; done \
 && rm -rf services/clsi/test/unit services/clsi/test/acceptance services/clsi/seccomp \
           services/clsi/scripts services/clsi/bin \
 && find services -mindepth 1 -maxdepth 1 ! -name clsi -exec rm -rf {} +

############ 3. Microsoft core fonts: opt-in (INCLUDE_MS_FONTS=1), never in a public image ############
# msfonts-0: nothing (an empty /fonts, so the COPY below works either way).
FROM --platform=linux/amd64 ${NODE_IMAGE} AS msfonts-0
RUN mkdir -p /fonts

# msfonts-1: the original Microsoft installers, downloaded by whoever builds the image (the EULA
# permits that end-user download). Same files/checksums as Debian's ttf-mscorefonts-installer, but
# fetched with retries (its postinst gives up on flaky SourceForge mirrors) in a separately cached
# stage. BuildKit skips this stage entirely when INCLUDE_MS_FONTS=0.
FROM --platform=linux/amd64 ${NODE_IMAGE} AS msfonts-1
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates cabextract \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /tmp/cab
RUN printf '%s\n' \
  '0524fe42951adc3a7eb870e32f0920313c71f170c859b5f770d82b4ee111e970  andale32.exe' \
  '85297a4d146e9c87ac6f74822734bdee5f4b2a722d7eaa584b7f2cbf76f478f6  arial32.exe' \
  'a425f0ffb6a1a5ede5b979ed6177f4f4f4fdef6ae7c302a7b7720ef332fec0a8  arialb32.exe' \
  '9c6df3feefde26d4e41d4a4fe5db2a89f9123a772594d7f59afd062625cd204e  comic32.exe' \
  'bb511d861655dde879ae552eb86b134d6fae67cb58502e6ff73ec5d9151f3384  courie32.exe' \
  '2c2c7dcda6606ea5cf08918fb7cd3f3359e9e84338dc690013f20cd42e930301  georgi32.exe' \
  '6061ef3b7401d9642f5dfdb5f2b376aa14663f6275e60a51207ad4facf2fccfb  impact32.exe' \
  'db56595ec6ef5d3de5c24994f001f03b2a13e37cee27bc25c58f6f43e8f807ab  times32.exe' \
  '5a690d9bb8510be1b8b4fe49f1f2319651fe51bbe54775ddddd8ef0bd07fdac9  trebuc32.exe' \
  'c1cb61255e363166794e47664e2f21af8e3a26cb6346eb8d2ae2fa85dd5aad96  verdan32.exe' \
  '64595b5abc1080fba8610c5c34fab5863408e806aafe84653ca8575bed17d75a  webdin32.exe' > SHA256SUMS \
 && for f in $(awk '{print $2}' SHA256SUMS); do \
      curl -fsSL --retry 8 --retry-all-errors --retry-delay 3 --connect-timeout 20 --max-time 300 \
           -o "$f" "https://downloads.sourceforge.net/corefonts/$f" || exit 1; \
    done \
 && sha256sum -c SHA256SUMS \
 && mkdir -p /fonts && for f in *.exe; do cabextract -q -d /fonts "$f"; done \
 && find /fonts -type f ! -iname '*.ttf' -delete && ls /fonts | grep -qi '^arial.ttf$'

# any other value than 0/1 fails here ("msfonts-x: not found")
FROM msfonts-${INCLUDE_MS_FONTS} AS msfonts

############ 4. runtime ############
FROM --platform=linux/amd64 ${NODE_IMAGE}
ARG UPSTREAM
ARG INCLUDE_MS_FONTS
ARG DEBIAN_FRONTEND=noninteractive
# fonts-liberation2: Liberation 2.x (SIL OFL 1.1), metric-compatible with Arial/Times New Roman/
# Courier New -- always installed, so documents written for the MS fonts keep their layout.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates perl python3 python3-pygments ghostscript qpdf fontconfig fonts-liberation2 \
      nginx-light tini procps tar gzip \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /usr/share/man/* /var/cache/debconf/*-old \
 # docs go, but every package's licence notice (/usr/share/doc/<pkg>/copyright) stays: the GPL/LGPL/
 # AGPL packages in here require it whenever the image is redistributed
 && find /usr/share/doc -type f ! -name copyright -delete && find /usr/share/doc -type d -empty -delete \
 && rm -f /etc/nginx/sites-enabled/default

COPY --from=msfonts /fonts /usr/share/fonts/truetype/msttcorefonts
COPY --from=texlive /usr/local/texlive /usr/local/texlive
# OSFONTDIR: kpathsea (XeTeX/LuaTeX file-name lookups, e.g. the Liberation aliases) also searches
# the system fonts, as on the desktop app.
ENV PATH=/usr/local/texlive/2025/bin/x86_64-linux:$PATH \
    TEXMFVAR=/opt/texmf-var \
    OSFONTDIR=/usr/share/fonts \
    HOME=/home/node \
    LANG=C.UTF-8 LC_ALL=C.UTF-8

# Make TL fonts visible to fontconfig (xelatex) and bake every cache as the runtime user,
# so a freshly woken container never rescans fonts.
# Without the MS fonts: fontspec.cfg maps Arial/Times New Roman/Courier New to Liberation (TEXMFLOCAL
# shadows fontspec's own cfg, whose content it repeats).
COPY compiler/rootfs/fonts /opt/cloudleaf/fonts
RUN cp /usr/local/texlive/2025/texmf-var/fonts/conf/texlive-fontconfig.conf /etc/fonts/conf.d/09-texlive.conf \
 && cp /opt/cloudleaf/fonts/35-cloudleaf-metric-aliases.conf /etc/fonts/conf.d/ \
 && if [ "$INCLUDE_MS_FONTS" = 0 ]; then \
      rmdir /usr/share/fonts/truetype/msttcorefonts \
      && mkdir -p /usr/local/texlive/texmf-local/tex/latex/cloudleaf \
      && cp /opt/cloudleaf/fonts/fontspec.cfg /usr/local/texlive/texmf-local/tex/latex/cloudleaf/ \
      && mktexlsr /usr/local/texlive/texmf-local >/dev/null; \
    fi \
 && fc-cache -fs >/dev/null \
 && mkdir -p /opt/texmf-var /data /etc/cloudleaf /opt/cloudleaf \
 && chown -R node:node /opt/texmf-var /data
USER node
RUN luaotfload-tool -u --force >/dev/null \
 && luaotfload-tool --find='Liberation Sans' | grep -qi liberation \
 && kpsewhich LiberationSans-Regular.ttf >/dev/null \
 && if [ "$INCLUDE_MS_FONTS" = 1 ]; then luaotfload-tool --find=Arial | grep -qi msttcorefonts; \
    else ! ls /usr/share/fonts/truetype | grep -qi msttcore && kpsewhich fontspec.cfg | grep -q texmf-local; fi \
 && (mtxrun --generate >/dev/null 2>&1 || true) \
 && kpsewhich -var-value=shell_escape | grep -qx t
USER root

COPY --from=clsi-build /overleaf /overleaf
COPY compiler/rootfs/latexmkrc /usr/local/share/latexmk/LatexMk
COPY compiler/rootfs/nginx.conf /etc/cloudleaf/nginx.conf
COPY compiler/rootfs/clsi-settings.cjs /etc/cloudleaf/clsi-settings.cjs
COPY --chmod=755 compiler/rootfs/entrypoint.sh /opt/cloudleaf/entrypoint.sh
COPY compiler/agent/agent.mjs /opt/cloudleaf/agent.mjs

# No secrets here: with shell-escape on, TeX can read the whole environment.
ENV NODE_ENV=production LOG_LEVEL=warn LOG_LEVEL_SOURCE=none \
    OVERLEAF_CONFIG=/etc/cloudleaf/clsi-settings.cjs \
    LISTEN_ADDRESS=127.0.0.1 LOAD_BALANCER_AGENT_REPORT_LOAD=false \
    CLSI_COMPILES_PATH=/data/compiles CLSI_OUTPUT_PATH=/data/output \
    CLSI_CACHE_PATH=/data/cache CLSI_UPLOAD_PATH=/data/uploads \
    COMPILE_SIZE_LIMIT=64mb FILESTORE_PARALLEL_FILE_DOWNLOADS=8 \
    PROCESS_LIFE_SPAN_LIMIT_MS=2000000000 \
    REQ_VALIDATION_MODE=enforce-log

USER node
WORKDIR /overleaf/services/clsi
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/cloudleaf/entrypoint.sh"]
