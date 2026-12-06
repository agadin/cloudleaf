-- Dashboard project folders + master search index.

-- ===== Dashboard folders (per user, nested via parent_id; NULL = top level) =====
CREATE TABLE project_folders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  parent_id TEXT,                       -- project_folders.id (same user) or NULL
  created INTEGER NOT NULL
);
CREATE INDEX project_folders_user ON project_folders(user_id, parent_id);

-- project -> folder (per user; a project is in at most one folder; absent = top level / unfiled)
CREATE TABLE project_folder_items (
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  PRIMARY KEY (user_id, project_id)
);
CREATE INDEX project_folder_items_folder ON project_folder_items(folder_id);

-- ===== Master search: full-text index of doc contents =====
-- One row per doc. Paths are resolved from `entities` at query time (renames never go stale).
-- trigram tokenizer = case-insensitive substring matching (LaTeX macros, partial words).
CREATE VIRTUAL TABLE doc_search USING fts5(
  project_id UNINDEXED,
  doc_id UNINDEXED,
  content,
  tokenize = 'trigram'
);

-- Which projects have been fully indexed (lazy backfill for projects created before the index existed).
CREATE TABLE search_index_state (
  project_id TEXT PRIMARY KEY,
  indexed_at INTEGER NOT NULL
);
