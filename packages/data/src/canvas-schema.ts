/** New canvas phase only. The tables/store migration schemas remain frozen. */
export const CANVAS_PHASE_VERSION = "workspace-canvas-v1";
export const CANVAS_UPDATE_SCHEMA = `
CREATE TABLE doc_updates (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  canvas_id TEXT NOT NULL,
  subdoc_guid TEXT,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX doc_updates_workspace_name ON doc_updates(workspace_id,name,seq);
`;

export const SYNC_GRANT_SCHEMA = `
CREATE TABLE sync_grants (
  token_hash TEXT PRIMARY KEY NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id),
  workspace_id TEXT NOT NULL,
  canvas_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('browser','job')),
  job_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
  revoked_at INTEGER,
  CHECK((purpose='browser' AND job_id IS NULL) OR (purpose='job' AND session_id IS NULL AND job_id IS NOT NULL)),
  FOREIGN KEY(workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id),
  FOREIGN KEY(workspace_id,canvas_id) REFERENCES canvases(workspace_id,id),
  FOREIGN KEY(workspace_id,user_id,job_id) REFERENCES generation_jobs(workspace_id,requester_id,id)
);
CREATE INDEX sync_grants_actor ON sync_grants(workspace_id,user_id);
CREATE INDEX sync_grants_session ON sync_grants(session_id);
CREATE TRIGGER sync_grants_member_left AFTER UPDATE OF status ON workspace_members
WHEN NEW.status <> 'active'
BEGIN
  UPDATE sync_grants SET revoked_at=NEW.updated_at WHERE workspace_id=NEW.workspace_id AND user_id=NEW.user_id AND revoked_at IS NULL;
END;
CREATE TRIGGER sync_grants_session_revoked AFTER UPDATE OF revoked_at ON sessions
WHEN NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE sync_grants SET revoked_at=NEW.revoked_at WHERE session_id=NEW.id AND revoked_at IS NULL;
END;
CREATE TRIGGER sync_grants_user_disabled AFTER UPDATE OF status ON users
WHEN NEW.status <> 'active'
BEGIN
  UPDATE sync_grants SET revoked_at=unixepoch()*1000 WHERE user_id=NEW.id AND revoked_at IS NULL;
END;
CREATE TRIGGER sync_grants_canvas_deleted AFTER UPDATE OF deleted_at ON canvases
WHEN NEW.deleted_at IS NOT NULL
BEGIN
  UPDATE sync_grants SET revoked_at=unixepoch()*1000 WHERE workspace_id=NEW.workspace_id AND canvas_id=NEW.id AND revoked_at IS NULL;
END;
`;

export function withMakeCanvasForeignKey(sql: string): string {
  const start = sql.indexOf("CREATE TABLE IF NOT EXISTS makes (");
  if (start < 0) throw new Error("makes schema missing");
  const end = sql.indexOf("\n);",start);
  return sql.slice(0,end) + ",\n  FOREIGN KEY (workspace_id,canvas_id) REFERENCES canvases(workspace_id,id)" + sql.slice(end);
}
