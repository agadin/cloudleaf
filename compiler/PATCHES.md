# Patches to upstream clsi

Upstream: `upstream/overleaf-cep/services/clsi` (Overleaf Extended CE). Patches live in
`compiler/patches/*.patch`, are applied in lexical order with `patch -p1 --forward` from the
monorepo root inside the `clsi-build` stage of `compiler/Dockerfile`; the build fails if one does not apply.

To regenerate a patch after an upstream bump:
```sh
cp -r upstream/overleaf-cep/services/clsi /tmp/a/services/clsi   # pristine
# edit /tmp/b/services/clsi/... then
diff -u a/services/clsi/app/js/X.js b/services/clsi/app/js/X.js > compiler/patches/000N-name.patch   # run from /tmp
```

## 0001-local-command-runner-timeout.patch

`app/js/LocalCommandRunner.js` ignored the `timeout` argument (it even logged
"timeouts and sandboxing are not enabled"), so a looping document ran until the 12-minute lock expired.

Change:
* start a timer for `timeout` ms (clsi passes `compile.options.timeout` seconds × 1000, max 600 s);
* on expiry `process.kill(-pid, 'SIGKILL')` – the command is spawned `detached`, so this kills the whole
  process group (latexmk, the TeX engine and any shell-escape children);
* in the `close` handler a timed-out run returns `Error('timed out')` with `err.timedout = true`, which
  `CompileController` maps to `status: "timedout"` (and `CompileManager` wipes the compile dir), exactly like
  upstream's DockerRunner;
* the timer is cleared on `close`/`error`; `stop` (SIGTERM via `kill`) keeps returning `terminated`.

Verified in `compiler/RESULTS.md` (infinite `\def\x{\x}\x` loop → `timedout` after the configured timeout, no
TeX processes left).

## Not patched (configured instead)

| Need | How |
|---|---|
| Local runner (no docker) | `DOCKER_RUNNER`/`SANDBOXED_COMPILES` unset |
| Output files on the same port | nginx (`compiler/rootfs/nginx.conf`) serves `/project/:pid/build/:bid/output/*` from `/data/output`, proxies the rest to `127.0.0.1:3013` |
| Shell escape | `shell_escape = t` appended to `/usr/local/texlive/2025/texmf.cnf` |
| Settings | `OVERLEAF_CONFIG=/etc/cloudleaf/clsi-settings.cjs` (port, no load-agent reporting, qpdf linearisation on, concurrency 4) |
| latexmk `$go_mode = 3` + `xdvipdfmx -z 6` | `compiler/rootfs/latexmkrc` → `/usr/local/share/latexmk/LatexMk` (CE's file plus a faster PNG re-encode level, see RESULTS.md) |
| Stale xelatex format in base image | `fmtutil-sys --all` in the texlive stage |
| Aux cache across sleeps | separate agent (`compiler/agent/agent.mjs`) under `/cloudleaf/aux/:pid`, no clsi change |
| PnP / NODE_OPTIONS | `YARN_NODE_LINKER=node-modules` at build so TeX children don't inherit PnP loader flags |
