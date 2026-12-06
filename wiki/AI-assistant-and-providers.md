# AI assistant and providers

The AI assistant runs on Cloudflare Workers AI by default, or on any OpenAI-compatible API or Anthropic, chosen
per feature. Reference: the "AI providers" section of
[docs/SETUP.md](https://github.com/agadin/cloudleaf/blob/main/docs/SETUP.md#ai-providers) and
[docs/DESKTOP.md](https://github.com/agadin/cloudleaf/blob/main/docs/DESKTOP.md#ai-providers-and-local-models).

## Features

- **Inline completion** (ghost text): appears shortly after you stop typing. **Tab** accepts, **Esc** dismisses,
  **Mod-→** accepts one word, **Alt-\\** triggers it manually. Mode: *Off*, *Code & math only* (default) or
  *Everywhere*. *Code & math only* covers math, tabular/array, TikZ/pgfplots, the preamble and macro definitions.
- **Chat**: the *AI assistant* tab next to the file tree. Context chips add the current file, the selection, the
  project outline and compile errors; type `@` to reference another file. Code blocks in answers can be inserted,
  replace the selection, be applied as a diff, or copied.
- **Commands**: **Mod-K** opens the command popup on the selection or at the cursor, with presets ("Make this a
  table", "Convert to align", "Fix this") or a free-form instruction. The result is shown as a diff with
  **Accept / Reject / Try again**. The commands are also in the command palette under "AI: …".
- **Fix with AI**: a button on error entries in the compile log. It opens the file, sends the error with the
  surrounding lines, and shows a minimal patch as a diff.
- **Usage and costs**: Settings → Usage & costs records the provider and model of every call, with tokens and
  estimated cost.

All AI edits go through the normal editor, so collaborators see them live and undo works.

### Limits

Rate limits and daily budget caps apply to every provider. The defaults are $2 per user and $10 per deployment
per UTC day, and 5,000 requests per user and 20,000 per deployment per day; they reset at 00:00 UTC. Change them
with the `AI_DAILY_*` variables ([Configuration reference](Configuration-reference)).

## Providers

| Provider | `AI_PROVIDER` | Notes |
|---|---|---|
| Cloudflare Workers AI | `workers-ai` | Default when the `ai` binding exists (Cloudflare deployments). No API key; billed to your Cloudflare account. |
| OpenAI-compatible Chat Completions API | `openai` | OpenAI, OpenRouter, Groq, Together, Mistral, and local servers: Ollama (`http://localhost:11434/v1`), LM Studio (`http://localhost:1234/v1`), llama.cpp `llama-server`. API key optional. A model name is required. |
| Anthropic Messages API | `anthropic` | `https://api.anthropic.com/v1`. Default models `claude-haiku-5-5` (inline) and `claude-sonnet-5-5` (chat, commands). An API key is required. |
| Off | `none` | AI features answer "AI is turned off"; inline suggestions stay empty. |

Default availability:

- **Cloudflare**: Workers AI with the models `AI_MODEL_INLINE` / `AI_MODEL_SMART` unless you set `AI_PROVIDER`.
- **Docker self-host**: Workers AI does not exist, so the server-wide provider is `none` unless you set
  `AI_PROVIDER`. Users can still pick a provider with their own key in Settings → AI.
- **Mac app**: Workers AI through your Cloudflare deployment (needs internet and sign-in), or any provider set in
  the app's own Settings → AI.

## Choosing a provider per feature

**Settings → AI → Providers** lets each user override the provider, base URL (with presets), model and API key for
each feature: inline suggestions, chat, and commands. The **Test** button sends one tiny request and shows the
latency or the provider's error. Example: a local Ollama model for inline suggestions and Anthropic for chat.

Presets: OpenAI, OpenRouter, Groq, Ollama (local), LM Studio (local), Anthropic.

## Per-user API keys and their encryption

- Keys that users enter are stored in D1 encrypted with **AES-256-GCM**, with a key derived (HKDF-SHA256) from
  the `AI_KEY_SECRET` secret.
- Keys are write-only: Settings shows only the last 4 characters.
- Without `AI_KEY_SECRET`, per-user keys are disabled; users can still choose providers that need no key (local
  servers) or use the deployment key.
- Changing `AI_KEY_SECRET` invalidates stored keys; users have to enter them again.
- `scripts/setup.mjs` (Cloudflare) creates `AI_KEY_SECRET`; on Docker it is generated on first start unless you
  set it. The Mac app encrypts keys with a per-install secret; its settings are separate from your server's.

## Server-wide settings

| Variable | Meaning |
|---|---|
| `AI_PROVIDER` | `workers-ai`, `openai`, `anthropic` or `none`. Unset: Workers AI if the `ai` binding exists, else off. |
| `AI_BASE_URL` | Endpoint of the server-wide provider (for `openai` / `anthropic`). |
| `AI_API_KEY` (secret) | Key of the server-wide provider. Only ever sent to the deployment's own endpoint, never to a base URL a user typed in. |
| `AI_MODEL_COMPLETE`, `AI_MODEL_CHAT`, `AI_MODEL_COMMANDS` | Model per feature for the server-wide provider. |
| `AI_MODEL_INLINE`, `AI_MODEL_SMART` | Workers AI models (inline; chat and commands). |
| `AI_KEY_SECRET` (secret) | Enables encrypted per-user keys. |
| `AI_ALLOW_CUSTOM_ENDPOINTS` | `1` lets every user enter any `http(s)` base URL. |
| `AI_GATEWAY_ID` | Cloudflare AI Gateway for Workers AI; empty calls Workers AI directly. |

Example, Anthropic for everything (Cloudflare):

```sh
npx wrangler secret put AI_API_KEY        # your Anthropic key
# wrangler.jsonc vars: "AI_PROVIDER": "anthropic"
```

Example, OpenRouter with per-user keys:

```sh
npx wrangler secret put AI_KEY_SECRET     # already set if you used scripts/setup.mjs
# vars: "AI_PROVIDER": "openai", "AI_BASE_URL": "https://openrouter.ai/api/v1", "AI_MODEL_CHAT": "anthropic/claude-sonnet-5-5", ...
```

On Docker, put the same variables in `selfhost/.env` and restart. When updating an existing Cloudflare deployment,
run the D1 migrations (they include `1300_ai_providers.sql`).

## Custom endpoints (SSRF rule)

A base URL makes the server send requests to that address, so not every user may set any URL:

- Without `AI_ALLOW_CUSTOM_ENDPOINTS=1`, only admins can enter arbitrary base URLs. In password mode that is the
  instance administrator; in Access mode every Access user counts as an admin (all are trusted owners).
- Everyone else is limited to the deployment's `AI_BASE_URL` and the official URLs of OpenAI, OpenRouter, Groq,
  Together, Mistral and Anthropic.
- With `AI_ALLOW_CUSTOM_ENDPOINTS=1`, every user may enter any `http(s)` base URL.
- Other URL schemes are always rejected, and base URLs may not contain credentials, a query string or a fragment.
- The rule is checked again on every request, so tightening it also applies to settings saved earlier.

## Local models with Ollama

> The Cloudflare-hosted site cannot reach a model on your own computer: a cloud deployment cannot reach
> `localhost` on your laptop. Use local models from the Mac app, or from a self-hosted server that can reach the
> model.

Local endpoints (loopback and private-network addresses) are recorded in Usage & costs with cost 0. Reasoning
("thinking") models are slow for inline suggestions; prefer a small non-reasoning code model there.

### In the Mac app

1. Install [Ollama](https://ollama.com) and pull a small code model:
   `ollama pull qwen2.5-coder:7b` (or `qwen2.5-coder:1.5b` on 8 GB Macs). Ollama serves an OpenAI-compatible API
   on `http://localhost:11434/v1`.
2. Settings → AI → Providers → *Inline suggestions*: Provider **OpenAI-compatible**, Presets → **Ollama (local)**,
   Model `qwen2.5-coder:7b`, no API key. Click **Test**, then **Save**.
3. Keep *Chat* and *Commands* on the default (Workers AI via your deployment), point them at Anthropic or OpenAI
   with your own key, or at a larger local model.

The app's local server calls the model directly from your Mac, so this works offline. LM Studio works the same way
(start its server; preset **LM Studio (local)**, `http://localhost:1234/v1`, model = the identifier LM Studio
shows). llama.cpp's `llama-server` serves `http://localhost:8080/v1`.

### On a self-hosted Docker server

The model server must be reachable from inside the `cloudleaf` container. Note that `localhost` in `AI_BASE_URL`
means the container itself, not the Docker host.

1. Run Ollama on a machine the `cloudleaf` container can reach, and pull a model
   (`ollama pull qwen2.5-coder:7b`).
2. In `selfhost/.env`, make it the server-wide provider:

   ```sh
   AI_PROVIDER=openai
   AI_BASE_URL=http://<ollama-host>:11434/v1
   AI_API_KEY=
   AI_MODEL_COMPLETE=qwen2.5-coder:7b
   AI_MODEL_CHAT=qwen2.5-coder:7b
   AI_MODEL_COMMANDS=qwen2.5-coder:7b
   ```

3. Restart: `docker compose -f selfhost/docker-compose.yml up -d`.
4. Open Settings → AI → Providers and click **Test**.

Because the URL is the deployment's own `AI_BASE_URL`, every user may use it without `AI_ALLOW_CUSTOM_ENDPOINTS`.
Alternatively, the administrator (or any user, with `AI_ALLOW_CUSTOM_ENDPOINTS=1`) can enter the Ollama URL for a
single feature in Settings → AI → Providers.
