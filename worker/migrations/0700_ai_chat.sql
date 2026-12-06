-- Cloudleaf AI chat history. One conversation = ai_chats row; messages in order of id.
CREATE TABLE IF NOT EXISTS ai_chats (
  id          TEXT    NOT NULL PRIMARY KEY,      -- 24-hex ObjectId
  user_id     TEXT    NOT NULL,
  project_id  TEXT    NOT NULL,
  title       TEXT    NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,                  -- ms since epoch
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_chats_project ON ai_chats (user_id, project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS ai_chat_messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id       TEXT    NOT NULL REFERENCES ai_chats (id) ON DELETE CASCADE,
  role          TEXT    NOT NULL,                -- 'user' | 'assistant'
  content       TEXT    NOT NULL,
  context_json  TEXT,                            -- user: which context chips were attached (labels only)
  model         TEXT,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_chat_messages_chat ON ai_chat_messages (chat_id, id);
