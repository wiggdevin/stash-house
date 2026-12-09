/**
 * Wave 4 tables phase. Shared by the staged migrator and (after repository cutover) the runtime.
 * The canvas and store phases must populate their registries before activating their respective runtimes.
 */
export const STORE_PHASE_VERSION = "workspace-store-v1";
export const TABLES_PHASE_VERSION = "workspace-tables-v1";

export const TENANT_TABLES = {
  boards: "created_by",
  saves: "created_by",
  items: "created_by",
  memberships: "created_by",
  favorites: "user_id",
  agent_conversations: "user_id",
  agent_messages: "user_id",
  generation_jobs: "requester_id",
  generation_spend: "requester_id",
  makes: "created_by",
  make_versions: "created_by",
  render_jobs: "requester_id",
  pills: "user_id",
  recent_searches: "user_id",
  board_prefs: "user_id",
  credentials: "user_id",
  credential_usage: "user_id",
} as const;

export const IDENTITY_TABLES = ["users", "identities", "workspaces", "workspace_members", "invitations", "sessions"] as const;

export const WORKSPACE_SCHEMA = `
CREATE TABLE IF NOT EXISTS boards (
  workspace_id TEXT NOT NULL, created_by TEXT NOT NULL,
  id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL, description TEXT,
  cover TEXT, parent_id TEXT, is_private INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,id), UNIQUE (workspace_id,slug),
  FOREIGN KEY (workspace_id,parent_id) REFERENCES boards(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,created_by) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE INDEX IF NOT EXISTS boards_parent ON boards(workspace_id,parent_id);
CREATE TABLE IF NOT EXISTS saves (
  workspace_id TEXT NOT NULL, created_by TEXT NOT NULL,
  id TEXT NOT NULL, board_id TEXT NOT NULL, item_id TEXT NOT NULL,
  part TEXT, ord TEXT NOT NULL, note TEXT, saved_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,board_id) REFERENCES boards(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,created_by) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS saves_unique ON saves(workspace_id,board_id,item_id,ifnull(part,''));
CREATE INDEX IF NOT EXISTS saves_order ON saves(workspace_id,board_id,ord);
CREATE TABLE IF NOT EXISTS items (
  workspace_id TEXT NOT NULL, created_by TEXT NOT NULL,
  id TEXT NOT NULL, kind TEXT NOT NULL, json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,created_by) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE INDEX IF NOT EXISTS items_kind ON items(workspace_id,kind,updated_at);
CREATE TABLE IF NOT EXISTS memberships (
  workspace_id TEXT NOT NULL, created_by TEXT NOT NULL,
  kit_id TEXT NOT NULL, item_id TEXT NOT NULL, part TEXT, role TEXT NOT NULL, ord TEXT NOT NULL,
  FOREIGN KEY (workspace_id,created_by) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS memberships_unique ON memberships(workspace_id,kit_id,item_id,ifnull(part,''));
CREATE INDEX IF NOT EXISTS memberships_order ON memberships(workspace_id,kit_id,ord);
CREATE TABLE IF NOT EXISTS favorites (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, item_id TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,user_id,item_id),
  FOREIGN KEY (workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE INDEX IF NOT EXISTS favorites_by_time ON favorites(workspace_id,user_id,created_at);
CREATE TABLE IF NOT EXISTS agent_conversations (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
  id TEXT NOT NULL, scope TEXT NOT NULL, title TEXT NOT NULL, claude_session TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,user_id,id),
  FOREIGN KEY (workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE INDEX IF NOT EXISTS agent_conversations_scope ON agent_conversations(workspace_id,user_id,scope,updated_at);
CREATE TABLE IF NOT EXISTS agent_messages (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
  id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  role TEXT NOT NULL, text TEXT NOT NULL, events TEXT NOT NULL DEFAULT '[]', context TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,user_id,id),
  FOREIGN KEY (workspace_id,user_id,conversation_id) REFERENCES agent_conversations(workspace_id,user_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS agent_messages_conv ON agent_messages(workspace_id,user_id,conversation_id,created_at);
CREATE TABLE IF NOT EXISTS generation_jobs (
  workspace_id TEXT NOT NULL, requester_id TEXT NOT NULL,
  id TEXT NOT NULL, status TEXT NOT NULL, item_id TEXT NOT NULL, canvas_id TEXT, json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,id), UNIQUE (workspace_id,requester_id,id),
  FOREIGN KEY (workspace_id,requester_id) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE INDEX IF NOT EXISTS generation_jobs_status ON generation_jobs(workspace_id,requester_id,status);
CREATE TABLE IF NOT EXISTS generation_spend (
  workspace_id TEXT NOT NULL, requester_id TEXT NOT NULL,
  job_id TEXT NOT NULL, day TEXT NOT NULL, provider TEXT NOT NULL, credits REAL NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,job_id),
  FOREIGN KEY (workspace_id,requester_id) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE INDEX IF NOT EXISTS generation_spend_day ON generation_spend(workspace_id,day,provider);
CREATE TABLE IF NOT EXISTS makes (
  workspace_id TEXT NOT NULL, created_by TEXT NOT NULL,
  id TEXT NOT NULL, canvas_id TEXT NOT NULL, frame_id TEXT NOT NULL, make_type TEXT NOT NULL, title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft', item_id TEXT, rev INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,created_by) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS makes_frame ON makes(workspace_id,canvas_id,frame_id);
CREATE INDEX IF NOT EXISTS makes_saved ON makes(workspace_id,status,updated_at);
CREATE TABLE IF NOT EXISTS make_versions (
  workspace_id TEXT NOT NULL, created_by TEXT NOT NULL,
  make_id TEXT NOT NULL, rev INTEGER NOT NULL, kind TEXT NOT NULL, json TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,make_id,rev),
  FOREIGN KEY (workspace_id,make_id) REFERENCES makes(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,created_by) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE TABLE IF NOT EXISTS render_jobs (
  workspace_id TEXT NOT NULL, requester_id TEXT NOT NULL,
  id TEXT NOT NULL, make_id TEXT NOT NULL, status TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,make_id) REFERENCES makes(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,requester_id) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE INDEX IF NOT EXISTS render_jobs_make ON render_jobs(workspace_id,make_id,created_at);
CREATE TABLE IF NOT EXISTS pills (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
  id TEXT NOT NULL, slug TEXT NOT NULL, label TEXT NOT NULL, source TEXT NOT NULL, filter TEXT NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0, position TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,user_id,id), UNIQUE (workspace_id,user_id,slug),
  FOREIGN KEY (workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE INDEX IF NOT EXISTS pills_position ON pills(workspace_id,user_id,position);
CREATE TABLE IF NOT EXISTS recent_searches (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, q TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,user_id,q),
  FOREIGN KEY (workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE INDEX IF NOT EXISTS recent_searches_at ON recent_searches(workspace_id,user_id,at);
CREATE TABLE IF NOT EXISTS board_prefs (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
  board_id TEXT NOT NULL, sort TEXT NOT NULL DEFAULT 'custom', seed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,user_id,board_id),
  FOREIGN KEY (workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE TABLE IF NOT EXISTS credentials (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
  id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, browser TEXT, hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, expires_at TEXT NOT NULL, revoked_at TEXT,
  PRIMARY KEY (workspace_id,id), UNIQUE (workspace_id,user_id,id),
  FOREIGN KEY (workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE INDEX IF NOT EXISTS credentials_actor ON credentials(workspace_id,user_id,kind,expires_at);
CREATE TABLE IF NOT EXISTS credential_usage (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
  credential_id TEXT NOT NULL, day TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id,credential_id,day),
  FOREIGN KEY (workspace_id,user_id,credential_id) REFERENCES credentials(workspace_id,user_id,id) ON DELETE CASCADE
);
-- Historical usage cannot authenticate a grant. Retain the quota history without retaining any old digest.
CREATE TABLE IF NOT EXISTS retired_credential_usage (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
  credential_id TEXT NOT NULL, day TEXT NOT NULL, bytes INTEGER NOT NULL,
  PRIMARY KEY (workspace_id,credential_id,day),
  FOREIGN KEY (workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE TABLE IF NOT EXISTS canvases (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, created_by TEXT NOT NULL,
  created_at TEXT NOT NULL, deleted_at TEXT,
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,created_by) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE TABLE IF NOT EXISTS canvas_subdocs (
  workspace_id TEXT NOT NULL, canvas_id TEXT NOT NULL, guid TEXT NOT NULL,
  PRIMARY KEY (workspace_id,canvas_id,guid),
  FOREIGN KEY (workspace_id,canvas_id) REFERENCES canvases(workspace_id,id) ON DELETE CASCADE
);
-- The makes -> canvases FK is activated with the canvas phase, once legacy documents have been registered.
CREATE TABLE IF NOT EXISTS uploads (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL, uploader_id TEXT NOT NULL,
  kind TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes >= 0), created_at TEXT NOT NULL, status TEXT NOT NULL,
  PRIMARY KEY (workspace_id,id), UNIQUE (workspace_id,path),
  FOREIGN KEY (workspace_id,uploader_id) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TEXT NOT NULL, receipt_digest TEXT NOT NULL, owner_email TEXT NOT NULL
);
`;

export const MEDIA_SCHEMA = `
CREATE TABLE IF NOT EXISTS web_ref_sets (
 workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, id TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,id),
 FOREIGN KEY(workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id)
);
`;
