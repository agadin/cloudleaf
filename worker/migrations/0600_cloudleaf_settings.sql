-- Cloudleaf settings page. See worker/src/api/routes/cloudleaf-settings.ts.

-- Cloudleaf-only per-user preferences (AI inline mode, compiler defaults, new-project defaults).
-- One JSON object per user, validated by CL_SETTINGS in cloudleaf-settings.ts; missing keys = defaults.
CREATE TABLE IF NOT EXISTS cloudleaf_settings (
  user_id       TEXT PRIMARY KEY,
  settings_json TEXT    NOT NULL DEFAULT '{}',
  updated_at    INTEGER NOT NULL
);

-- Cached storage usage (R2 object sizes summed per user + D1 size); recomputed on demand / when stale.
CREATE TABLE IF NOT EXISTS cloudleaf_storage_cache (
  user_id     TEXT PRIMARY KEY,
  json        TEXT    NOT NULL,
  computed_at INTEGER NOT NULL
);

-- Compile accounting for the "Usage & costs" container estimate. One row per user × UTC day.
CREATE TABLE IF NOT EXISTS compile_usage (
  user_id     TEXT    NOT NULL,
  day         TEXT    NOT NULL,            -- 'YYYY-MM-DD' (UTC)
  compiles    INTEGER NOT NULL DEFAULT 0,
  compile_ms  INTEGER NOT NULL DEFAULT 0,  -- wall time of /compile requests (container busy time)
  cold_starts INTEGER NOT NULL DEFAULT 0,  -- compiles that had to start the container
  idle_ms     INTEGER NOT NULL DEFAULT 0,  -- idle timeout in force at each cold start (awake tail estimate)
  PRIMARY KEY (user_id, day)
);
