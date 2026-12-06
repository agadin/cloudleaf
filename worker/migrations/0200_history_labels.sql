-- History labels (project-history Mongo `projectHistoryLabels`, LabelsManager.js).
-- version = history-v1 project version the label points at; created_at = ms since epoch.
CREATE TABLE IF NOT EXISTS history_labels (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  comment TEXT NOT NULL,
  version INTEGER NOT NULL,
  user_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS history_labels_project ON history_labels(project_id, created_at);
