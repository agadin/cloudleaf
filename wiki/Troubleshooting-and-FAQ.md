# Troubleshooting and FAQ

Problems the documentation covers, by area. More detail: the troubleshooting sections of
[docs/SETUP.md](https://github.com/agadin/cloudleaf/blob/main/docs/SETUP.md#troubleshooting) and
[docs/SELF_HOSTING.md](https://github.com/agadin/cloudleaf/blob/main/docs/SELF_HOSTING.md#troubleshooting).

## Sign-in

**Every request returns 403 (Access mode).** `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` are empty or wrong. With both
empty (and no `DEV_USER_EMAIL`), the Worker refuses every request. Set them as described in
[Sign-in and sharing](Sign-in-and-sharing) and redeploy. On Docker the log warns
"AUTH_MODE=access without ACCESS_TEAM_DOMAIN and ACCESS_AUD: every request will be refused."

**Login works, but I am sent back to the login page (Docker).** The browser dropped the `Secure` login cookie
because the site is served over plain HTTP. Use HTTPS, or `INSECURE_HTTP_COOKIES=1` on a trusted LAN.

**Lost the setup token** (password mode, before the administrator exists):

- Cloudflare: `npx wrangler secret put SETUP_TOKEN` with a new random value of at least 16 characters.
- Docker: set a new `SETUP_TOKEN` in `selfhost/.env` and run `docker compose -f selfhost/docker-compose.yml up -d`.

**Locked-out administrator.** Delete the administrator's password, set a new `SETUP_TOKEN`, and use `/setup-admin`
again. Projects are kept; signing up again with the same email keeps them.

- Cloudflare:
  `npx wrangler d1 execute <name> --remote --command "DELETE FROM auth_credentials WHERE is_admin = 1"`
- Docker: see the command in
  [docs/SELF_HOSTING.md](https://github.com/agadin/cloudleaf/blob/main/docs/SELF_HOSTING.md#troubleshooting).

**"Incorrect email or password" even with the right password.** After 5 failures for one email and IP (or 30 for
one IP) within 15 minutes, logins are locked for 15 minutes, even with the correct password.

**There is no "forgot password" link.** Cloudleaf sends no email. The administrator creates a reset link in
Settings → Account → Users.

**Invite emails never arrive.** Cloudleaf sends no email at all: copy the invite link and send it yourself.

## Compiling

**The first compile after a while takes longer (Cloudflare).** The compile container starts on demand and sleeps
after the idle timeout (Settings → Compiler). A compile waits for it to start. Opening a project shows its last
PDF at once from storage; only if the project changed since does a compile (and possibly a container start) follow.

**Compiles report "unavailable" in local development.** `npx wrangler dev --enable-containers=false` runs without
the compile container. Start Docker and drop the flag to compile.

**Compiles fail with "compile server unavailable" or time out (Docker).** Check
`docker compose -f selfhost/docker-compose.yml ps`: the `compiler` service should be healthy. Both containers must
see the same `COMPILE_TOKEN`; the compiler logs show `403` for a mismatch.

**Compiles are slow on a Raspberry Pi, Ampere or Apple silicon host (Docker).** The compile image is x86_64 only
and runs emulated on arm64.

**`\setmainfont{Georgia}` (or Verdana, …) fails with "The font … cannot be found".** Only Arial, Times New Roman and
Courier New have free Liberation substitutes. Other Microsoft fonts need the optional Microsoft core fonts. See
[Compiling and fonts](Compiling-and-fonts).

**A document compiles in the Mac app but not on the server (xelatex).** On macOS, `xelatex` also sees fonts in
`~/Library/Fonts`, which the server cannot.

**`minted`, `svg` or `gnuplottex` fail in the Mac app.** Shell escape is off by default in the Mac app. Enable it
for that project in Settings → Projects → *Shell escape*. `minted` also needs Pygments, and `.eps` figures need
Ghostscript (e.g. from Homebrew).

**The Mac app says to install TeX Live.** Until TeX Live 2025 is installed (Settings → Compiler), *Auto* uses
Docker if it is running, otherwise compiling explains what to do.

## AI

**"AI is turned off" / AI does not answer on Docker.** Workers AI exists only on Cloudflare, so on Docker the
server-wide provider is `none` by default. Set `AI_PROVIDER` and related variables in `selfhost/.env`, or add your
own key in Settings → AI → Providers. See [AI assistant and providers](AI-assistant-and-providers).

**"Per-user API keys are disabled on this deployment".** `AI_KEY_SECRET` is not set. `scripts/setup.mjs` creates
it; by hand use `npx wrangler secret put AI_KEY_SECRET` with a long random value (e.g. `openssl rand -hex 32`).

**"Your stored API key could not be decrypted".** `AI_KEY_SECRET` changed. Enter the key again in Settings → AI.

**"Custom AI endpoints are disabled on this deployment".** Non-admin users may only use the official provider URLs
and the deployment's `AI_BASE_URL`. Ask the administrator to set `AI_ALLOW_CUSTOM_ENDPOINTS=1`, or to configure the
endpoint as the server-wide `AI_BASE_URL`.

**"No model is set for this AI feature".** OpenAI-compatible providers have no default model. Enter one in
Settings → AI, or set `AI_MODEL_COMPLETE` / `AI_MODEL_CHAT` / `AI_MODEL_COMMANDS`.

**"An Anthropic API key is required".** Add a key in Settings → AI, or set `AI_API_KEY` for the deployment.

**"Daily AI budget reached".** The daily cost or request cap was hit; it resets at 00:00 UTC. Raise it with the
`AI_DAILY_*` variables ([Configuration reference](Configuration-reference)).

**My local Ollama model does not work on the Cloudflare-hosted site.** A cloud deployment cannot reach `localhost`
on your computer. Use the model from the Mac app, or from a self-hosted server that can reach it.

**"AI needs an internet connection" in the Mac app.** Workers AI is only available through your cloud deployment.
Offline, set the AI features to a local model.

## Docker

**`cannot start: …` in the `cloudleaf` logs.** A setting is missing or invalid (`PUBLIC_URL`, `COMPILE_TOKEN`, …).
The message says which.

**The editor loads but shows "disconnected".** The proxy does not pass websockets (see the nginx `Upgrade` headers
in [Self-hosting with Docker](Self-hosting-with-Docker#https-with-a-reverse-proxy)), or `PUBLIC_URL` does not
match the address in the browser.

**Can I run Cloudleaf under a sub-path such as `https://example.com/latex/`?** No. `PUBLIC_URL` must be an origin
without a path.

## Mac app

**The menu-bar icon shows "!".** Either the login expired (use *Sign In Again…*), deletions are being held by the
deletion guard (approve them in Settings with **Allow deletions**), or there are conflicts (listed in Settings).

**A file named `name (conflict YYYY-MM-DD HHMM).ext` appeared.** The file changed on both sides since the last
sync. Merge what you need and delete the copy.

**I deleted a project locally and it came back.** Deleting a whole project is not synced. Delete projects on the
website.

**A file was not uploaded.** Files over 50 MB, symlinks and non-UTF-8 file names are skipped, and two files whose
names differ only in case cannot both exist in a macOS folder.

**Does the Mac app run on Intel Macs?** No, Apple silicon only.

## General

**Do I need the Workers Paid plan?** Yes, for Cloudflare: Durable Objects with SQLite storage and Containers are not
available on the Free plan. Docker self-hosting and the Mac app need no Cloudflare account.

**Is Cloudleaf affiliated with Overleaf?** No. It is based on Overleaf Community Edition and Overleaf Extended CE,
and is not affiliated with or endorsed by Overleaf or Digital Science.
