-- Cloudleaf D1 schema. Doc *content* is NOT stored here: it lives in ProjectDO SQLite
-- (and R2 for big docs). Dates are INTEGER milliseconds since epoch; ids are 24-hex ObjectIds unless noted.

-- ===== Users =====
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,                 -- Access identity (lower-cased)
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  institution TEXT NOT NULL DEFAULT '',
  is_admin INTEGER NOT NULL DEFAULT 1,
  sign_up_date INTEGER NOT NULL,
  last_logged_in INTEGER,
  ace_json TEXT NOT NULL DEFAULT '{}',        -- User.ace.* editor settings (mode, theme, fontSize, ...)
  flags_json TEXT NOT NULL DEFAULT '{}',      -- completedTutorials, alpha/beta/labs, refProviders, featureSwitches
  github_token_enc TEXT                       -- git-sync PAT (encrypted with GITHUB_TOKEN_KEY)
);

-- per-user spell-check dictionary (ol-learnedWords)
CREATE TABLE spelling_words (
  user_id TEXT NOT NULL,
  word TEXT NOT NULL,
  PRIMARY KEY (user_id, word)
);

-- ===== Projects =====
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  compiler TEXT NOT NULL DEFAULT 'pdflatex',
  image_name TEXT,
  spell_check_language TEXT NOT NULL DEFAULT 'en',
  png2pdf INTEGER NOT NULL DEFAULT 0,
  reference_format TEXT,
  root_doc_id TEXT,
  main_bibliography_doc_id TEXT,
  public_access_level TEXT NOT NULL DEFAULT 'private',  -- serialised as `publicAccesLevel` (sic)
  token_read_only TEXT UNIQUE,
  token_read_write TEXT UNIQUE,
  token_read_write_prefix TEXT,
  track_changes_json TEXT,                    -- true/false or {userId:true,__guests__:true}
  version INTEGER NOT NULL DEFAULT 0,         -- Project.version: bumped on every structure change
  history_version INTEGER NOT NULL DEFAULT 0, -- latest history end version
  created INTEGER NOT NULL,
  last_updated INTEGER NOT NULL,
  last_updated_by TEXT,
  last_opened INTEGER,
  deleted_at INTEGER                          -- soft delete
);
CREATE INDEX projects_owner ON projects(owner_id, last_updated DESC);

-- per-user archived/trashed state (arrays of user ids in Mongo)
CREATE TABLE project_user_state (
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  trashed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, user_id)
);

-- File tree. Root folder: type='folder', parent_id NULL, name 'rootFolder'.
CREATE TABLE entities (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('doc', 'file', 'folder')),
  name TEXT NOT NULL,
  parent_id TEXT,
  hash TEXT,                                  -- files: git blob sha1
  size INTEGER,                               -- files: byte length
  created INTEGER NOT NULL,
  linked_file_data_json TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER
);
CREATE INDEX entities_project ON entities(project_id, deleted);
CREATE INDEX entities_parent ON entities(parent_id);

-- Blob reference set (ACL for /project/:id/blob/:hash, and GC). Bytes live in R2 at R2Keys.blob(hash).
CREATE TABLE project_blobs (
  project_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  byte_length INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, hash)
);
CREATE INDEX project_blobs_hash ON project_blobs(hash);

-- ===== Tags =====
CREATE TABLE tags (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT
);
CREATE INDEX tags_user ON tags(user_id);
CREATE TABLE tag_projects (
  tag_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  PRIMARY KEY (tag_id, project_id)
);
CREATE INDEX tag_projects_project ON tag_projects(project_id);

-- ===== Collaborators (keyed by Access email, for later co-authors) =====
CREATE TABLE project_members (
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  privilege TEXT NOT NULL,                    -- 'readAndWrite' | 'readOnly' | 'review'
  pending INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user ON project_members(user_id);
CREATE TABLE project_invites (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  email TEXT NOT NULL,
  privileges TEXT NOT NULL,
  sending_user_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (project_id, email)
);

-- ===== Chat + review comments =====
-- thread_id NULL = global project chat; otherwise a review-comment thread (thread id == comment range id).
CREATE TABLE comment_threads (
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  resolved_by TEXT,
  resolved_at INTEGER,
  PRIMARY KEY (project_id, thread_id)
);
CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  thread_id TEXT,
  user_id TEXT,
  content TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  edited_at INTEGER
);
CREATE INDEX chat_messages_room ON chat_messages(project_id, thread_id, timestamp);

-- ===== Modules (placeholders, filled in by later migrations) =====
CREATE TABLE templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  description_md TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  author_md TEXT NOT NULL DEFAULT '',
  license TEXT NOT NULL DEFAULT '',
  main_file TEXT NOT NULL DEFAULT 'main.tex',
  compiler TEXT NOT NULL DEFAULT 'pdflatex',
  image_name TEXT,
  language TEXT NOT NULL DEFAULT 'en',
  version INTEGER NOT NULL DEFAULT 1,
  owner_id TEXT,
  last_updated INTEGER NOT NULL
);

CREATE TABLE git_sync_states (
  project_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'github',
  repo_full_name TEXT NOT NULL,
  default_branch TEXT,
  path_prefix TEXT NOT NULL DEFAULT '',
  merge_status TEXT NOT NULL DEFAULT 'clean',
  last_sync_commit TEXT,
  last_sync_version INTEGER,
  last_error TEXT,
  last_attempt_at INTEGER,
  PRIMARY KEY (project_id, provider)
);
