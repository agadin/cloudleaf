-- Built-in password login (AUTH_MODE=password). Unused in Access mode.
-- Secrets are never stored in clear: sessions/tokens are kept as SHA-256 hex of the random value the
-- browser holds; passwords as PBKDF2-SHA256 (see worker/src/auth/crypto.ts for the format).

-- one row per user who can log in with a password; is_admin here (not users.is_admin, which is 1 for
-- every Access-mode user) decides who may invite users and issue reset links
CREATE TABLE auth_credentials (
  user_id TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE auth_sessions (
  id TEXT PRIMARY KEY,            -- sha256 hex of the cookie value
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,    -- absolute expiry; idle expiry is checked against last_seen_at
  user_agent TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT ''
);
CREATE INDEX auth_sessions_user ON auth_sessions(user_id);
CREATE INDEX auth_sessions_expiry ON auth_sessions(expires_at);

-- invite + password-reset links (single use, expiring)
CREATE TABLE auth_tokens (
  id TEXT PRIMARY KEY,            -- sha256 hex of the token in the link
  kind TEXT NOT NULL,             -- 'invite' | 'reset'
  email TEXT NOT NULL,
  user_id TEXT,                   -- reset: the user; invite: null until accepted
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX auth_tokens_kind_email ON auth_tokens(kind, email);

-- failed-attempt counters for login (per IP+email and per IP) and the setup-admin token gate
CREATE TABLE auth_rate_limits (
  key TEXT PRIMARY KEY,           -- sha256 hex of "<scope>:<ip>[:<email>]"
  fails INTEGER NOT NULL,
  window_start INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0
);
