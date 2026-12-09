-- Identical DDL in 33e0759 (wave 2) and be7652b (wave 3).

CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, description TEXT,
  cover TEXT, parent_id TEXT REFERENCES boards(id) ON DELETE CASCADE, is_private INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS saves (
  id TEXT PRIMARY KEY, board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE, item_id TEXT NOT NULL,
  part TEXT, ord TEXT NOT NULL, note TEXT, saved_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS saves_unique ON saves(board_id, item_id, ifnull(part, ''));
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memberships (
  kit_id TEXT NOT NULL, item_id TEXT NOT NULL, part TEXT, role TEXT NOT NULL, ord TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS memberships_unique ON memberships(kit_id, item_id, ifnull(part, ''));


CREATE TABLE IF NOT EXISTS favorites (
  user_id TEXT NOT NULL DEFAULT 'local', item_id TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, item_id)
);
CREATE INDEX IF NOT EXISTS favorites_by_time ON favorites(user_id, created_at);
CREATE TABLE IF NOT EXISTS agent_conversations (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, title TEXT NOT NULL, claude_session TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_conversations_scope ON agent_conversations(scope, updated_at);
CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL, text TEXT NOT NULL, events TEXT NOT NULL DEFAULT '[]', context TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_messages_conv ON agent_messages(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS generation_jobs (
  id TEXT PRIMARY KEY, status TEXT NOT NULL, item_id TEXT NOT NULL, canvas_id TEXT, json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS generation_jobs_status ON generation_jobs(status);
CREATE TABLE IF NOT EXISTS generation_spend (
  job_id TEXT PRIMARY KEY, day TEXT NOT NULL, provider TEXT NOT NULL, credits REAL NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS generation_spend_day ON generation_spend(day, provider);


CREATE TABLE IF NOT EXISTS makes (
  id TEXT PRIMARY KEY, canvas_id TEXT NOT NULL, frame_id TEXT NOT NULL, make_type TEXT NOT NULL, title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft', item_id TEXT, rev INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS makes_frame ON makes(canvas_id, frame_id);
CREATE INDEX IF NOT EXISTS makes_saved ON makes(status, updated_at);
CREATE TABLE IF NOT EXISTS make_versions (
  make_id TEXT NOT NULL REFERENCES makes(id) ON DELETE CASCADE, rev INTEGER NOT NULL, kind TEXT NOT NULL,
  json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (make_id, rev)
);
CREATE TABLE IF NOT EXISTS render_jobs (
  id TEXT PRIMARY KEY, make_id TEXT NOT NULL REFERENCES makes(id) ON DELETE CASCADE, status TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS render_jobs_make ON render_jobs(make_id, created_at);
CREATE TABLE IF NOT EXISTS pills (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, label TEXT NOT NULL, source TEXT NOT NULL, filter TEXT NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0, position TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recent_searches (q TEXT PRIMARY KEY, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS recent_searches_at ON recent_searches(at);
CREATE TABLE IF NOT EXISTS board_prefs (
  board_id TEXT PRIMARY KEY, sort TEXT NOT NULL DEFAULT 'custom', seed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
);


CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, browser TEXT, hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, expires_at TEXT NOT NULL, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS credential_usage (
  credential_id TEXT NOT NULL, day TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (credential_id, day)
);
