-- Git-sync: one-way push Cloudleaf → GitHub with a fine-grained PAT.
-- Supersedes the 0001 placeholders `users.github_token_enc` and `git_sync_states` (left unused).
-- Dates are INTEGER ms since epoch.

-- GitHub PAT per user, AES-256-GCM encrypted with a key derived from the GITHUB_TOKEN_KEY secret
-- ("v1.<iv>.<ciphertext>", AAD = user_id). The plaintext token is never stored or logged.
CREATE TABLE gitsync_tokens (
  user_id TEXT PRIMARY KEY,
  token_enc TEXT NOT NULL,
  login TEXT NOT NULL DEFAULT '',          -- GitHub login the token belongs to
  expires_at INTEGER,                      -- from GitHub-Authentication-Token-Expiration, if any
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- One GitHub repository per project.
CREATE TABLE gitsync_links (
  project_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,                   -- whose token pushes
  repo_full_name TEXT NOT NULL,            -- owner/name
  branch TEXT NOT NULL DEFAULT 'main',
  schedule TEXT NOT NULL DEFAULT 'off' CHECK (schedule IN ('off', 'hourly', 'daily')),
  next_run_at INTEGER,                     -- next scheduled push (NULL when schedule = off)
  status TEXT NOT NULL DEFAULT 'idle',     -- idle | pushing | ok | pending | rate_limited | error
  last_error TEXT,
  last_commit_sha TEXT,                    -- commit created by (or verified at) the last successful push
  last_tree_sha TEXT,                      -- remote tree sha of that commit
  local_tree_sha TEXT,                     -- git tree sha of the project snapshot pushed (fast no-op check)
  last_pushed_at INTEGER,                  -- last time a commit was created
  last_attempt_at INTEGER,
  progress_json TEXT,                      -- {"uploaded":n,"remaining":m} while a big export continues across alarms
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX gitsync_links_user ON gitsync_links(user_id, next_run_at);

-- All-projects backup repository (projects/<slug>/…) per user.
CREATE TABLE gitsync_backups (
  user_id TEXT PRIMARY KEY,
  repo_full_name TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT 'main',
  schedule TEXT NOT NULL DEFAULT 'daily' CHECK (schedule IN ('off', 'hourly', 'daily')),
  next_run_at INTEGER,
  status TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT,
  last_commit_sha TEXT,
  last_tree_sha TEXT,
  last_pushed_at INTEGER,
  last_attempt_at INTEGER,
  progress_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
