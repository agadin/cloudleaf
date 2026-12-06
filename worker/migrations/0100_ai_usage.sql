-- Cloudleaf AI usage accounting (numbered apart from the core migrations).
-- One row per user × UTC day × model × kind; counters are incremented with an UPSERT.
CREATE TABLE IF NOT EXISTS ai_usage (
  user_id             TEXT    NOT NULL,
  day                 TEXT    NOT NULL,            -- 'YYYY-MM-DD' (UTC)
  model               TEXT    NOT NULL,
  kind                TEXT    NOT NULL,            -- 'inline' | 'command' | 'fix'
  requests            INTEGER NOT NULL DEFAULT 0,  -- model calls actually made (billed)
  cache_hits          INTEGER NOT NULL DEFAULT 0,  -- served from the Worker's cache (not billed)
  rate_limited        INTEGER NOT NULL DEFAULT 0,  -- rejected by our limiter or upstream 429
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  cost_microusd       INTEGER NOT NULL DEFAULT 0,  -- estimated, from worker/src/ai/tokens.ts price table
  PRIMARY KEY (user_id, day, model, kind)
);
CREATE INDEX IF NOT EXISTS ai_usage_user_day ON ai_usage (user_id, day);
