-- Encrypted backups: .clbak archives of all projects pushed to a GitHub repo.
-- Reuses the GitHub PAT in gitsync_tokens. Dates are INTEGER ms since epoch.

CREATE TABLE backup_config (
  user_id TEXT PRIMARY KEY,
  repo_full_name TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT 'main',
  schedule TEXT NOT NULL DEFAULT 'daily' CHECK (schedule IN ('off', 'daily', 'weekly')),
  retention INTEGER NOT NULL DEFAULT 10,       -- keep the last N backups in the tree (older stay in git history)
  include_history INTEGER NOT NULL DEFAULT 0,  -- also archive each project's full edit history
  key_mode TEXT NOT NULL CHECK (key_mode IN ('stored', 'passphrase')),
  key_enc TEXT,                                -- stored mode: random 256-bit key wrapped with BACKUP_KEY_WRAP/GITHUB_TOKEN_KEY
  key_fingerprint TEXT NOT NULL,               -- of the stored key / passphrase-derived key
  kdf_salt TEXT,                               -- passphrase mode: base64url PBKDF2 salt (passphrase itself is never stored)
  kdf_iterations INTEGER,
  key_created_at INTEGER NOT NULL,
  key_confirmed_at INTEGER,                    -- user confirmed they saved the recovery key
  next_run_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE backup_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  trigger TEXT NOT NULL,                       -- manual | schedule
  status TEXT NOT NULL,                        -- queued | building | uploading | committing | ok | error
  progress REAL NOT NULL DEFAULT 0,            -- 0..1
  phase_text TEXT,
  repo_full_name TEXT,
  branch TEXT,
  key_fingerprint TEXT,
  key_mode TEXT,
  plain_size INTEGER,
  size INTEGER,                                -- .clbak bytes
  sha256 TEXT,
  parts_json TEXT,                             -- [{name,size,sha256,gitSha?}]
  parts_done INTEGER NOT NULL DEFAULT 0,
  project_count INTEGER,
  manifest_path TEXT,
  commit_sha TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX backup_runs_user ON backup_runs(user_id, started_at DESC);

CREATE TABLE backup_restores (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  source TEXT NOT NULL,                        -- upload | repo
  source_ref TEXT,                             -- manifest path (repo)
  status TEXT NOT NULL,                        -- uploading | queued | fetching | decrypting | importing | ok | error
  progress REAL NOT NULL DEFAULT 0,
  phase_text TEXT,
  upload_id TEXT,                              -- R2 multipart upload id while the browser uploads
  upload_parts_json TEXT,                      -- [{partNumber, etag}]
  upload_size INTEGER,
  keep_names INTEGER NOT NULL DEFAULT 0,       -- account was empty: keep original project names
  state_json TEXT,                             -- import checkpoint {done:[{old,new,name}], current:{old,new}|null}
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX backup_restores_user ON backup_restores(user_id, started_at DESC);
