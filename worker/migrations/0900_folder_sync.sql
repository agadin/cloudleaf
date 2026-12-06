-- Folder sync (desktop app). Cheap per-project change cursor for doc edits.
-- ProjectDO bumps `seq` from its debounced search-index flush (~10 s after an edit); structure changes
-- already bump projects.version. Desktop clients poll GET /api/cloudleaf/sync/projects (D1 only).
CREATE TABLE sync_doc_cursor (
  project_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
