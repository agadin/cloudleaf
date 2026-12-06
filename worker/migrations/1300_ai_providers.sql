-- Pluggable AI providers (worker/src/ai/provider-config.ts). Everything here is optional: with no rows
-- every feature uses the deployment default (AI_PROVIDER, else Workers AI when the AI binding exists).

-- Per-user, per-feature overrides ('complete' | 'chat' | 'commands'). Empty strings = inherit the
-- deployment default for that field.
CREATE TABLE IF NOT EXISTS ai_user_features (
  user_id    TEXT    NOT NULL,
  feature    TEXT    NOT NULL,
  provider   TEXT    NOT NULL DEFAULT '',  -- 'workers-ai' | 'openai' | 'anthropic' | 'none' | '' (inherit)
  base_url   TEXT    NOT NULL DEFAULT '',
  model      TEXT    NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, feature)
);

-- Per-user API keys, one per provider + base URL (shared by every feature that uses that endpoint).
-- AES-256-GCM ciphertext (key derived from the AI_KEY_SECRET secret); never returned to clients.
CREATE TABLE IF NOT EXISTS ai_user_keys (
  user_id    TEXT    NOT NULL,
  provider   TEXT    NOT NULL,
  base_url   TEXT    NOT NULL,             -- normalised (no trailing slash)
  ciphertext TEXT    NOT NULL,
  last4      TEXT    NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider, base_url)
);

-- Usage rows record which provider served them; cost of models missing from the price table is unknown.
ALTER TABLE ai_usage ADD COLUMN provider TEXT NOT NULL DEFAULT 'workers-ai';
ALTER TABLE ai_usage ADD COLUMN unpriced_requests INTEGER NOT NULL DEFAULT 0;
