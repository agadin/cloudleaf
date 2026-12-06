-- Index for the global daily AI spend cap (worker/src/ai/usage.ts getDailySpend: WHERE day = ?).
-- The existing ai_usage_user_day index leads with user_id, so it cannot serve a day-only lookup.
CREATE INDEX IF NOT EXISTS ai_usage_day ON ai_usage (day);
