import type { DatabaseSync } from "node:sqlite";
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
CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id),
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('canvas','library')),
  canvas_id TEXT,
  credential_hash TEXT NOT NULL CHECK(length(credential_hash)=64),
  tools TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  ended_at INTEGER,
  web_searches INTEGER NOT NULL DEFAULT 0,
  CHECK((scope_kind='canvas' AND canvas_id IS NOT NULL) OR (scope_kind='library' AND canvas_id IS NULL)),
  FOREIGN KEY(workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id)
);
CREATE TABLE sync_grants (
  token_hash TEXT PRIMARY KEY NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id),
  workspace_id TEXT NOT NULL,
  canvas_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('browser','job','run')),
  job_id TEXT,
  run_id TEXT REFERENCES agent_runs(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
  revoked_at INTEGER,
  CHECK((purpose='browser' AND job_id IS NULL AND run_id IS NULL) OR (purpose='job' AND session_id IS NULL AND job_id IS NOT NULL AND run_id IS NULL) OR (purpose='run' AND session_id IS NOT NULL AND job_id IS NULL AND run_id IS NOT NULL)),
  FOREIGN KEY(workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id),
  FOREIGN KEY(workspace_id,canvas_id) REFERENCES canvases(workspace_id,id),
  FOREIGN KEY(workspace_id,user_id,job_id) REFERENCES generation_jobs(workspace_id,requester_id,id)
);
CREATE INDEX sync_grants_run ON sync_grants(run_id);
CREATE TRIGGER agent_runs_end AFTER UPDATE OF ended_at ON agent_runs
WHEN NEW.ended_at IS NOT NULL
BEGIN
  UPDATE sync_grants SET revoked_at=NEW.ended_at WHERE run_id=NEW.id AND revoked_at IS NULL;
END;
CREATE TRIGGER agent_runs_no_reopen BEFORE UPDATE OF ended_at ON agent_runs
WHEN OLD.ended_at IS NOT NULL AND NEW.ended_at IS NOT OLD.ended_at
BEGIN
  SELECT RAISE(ABORT,'ended run is permanent');
END;
CREATE TRIGGER agent_runs_member_left AFTER UPDATE OF status,role ON workspace_members
WHEN NEW.status<>'active' OR NEW.role<>'owner'
BEGIN
  UPDATE agent_runs SET ended_at=unixepoch()*1000,web_searches=0 WHERE workspace_id=NEW.workspace_id AND user_id=NEW.user_id AND ended_at IS NULL;
END;
CREATE TRIGGER agent_runs_session_revoked AFTER UPDATE OF revoked_at ON sessions
WHEN NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE agent_runs SET ended_at=NEW.revoked_at,web_searches=0 WHERE session_id=NEW.id AND ended_at IS NULL;
END;
CREATE TRIGGER agent_runs_user_disabled AFTER UPDATE OF status ON users
WHEN NEW.status<>'active'
BEGIN
  UPDATE agent_runs SET ended_at=unixepoch()*1000,web_searches=0 WHERE user_id=NEW.id AND ended_at IS NULL;
END;
CREATE TRIGGER agent_runs_canvas_deleted AFTER UPDATE OF deleted_at ON canvases
WHEN NEW.deleted_at IS NOT NULL
BEGIN
  UPDATE agent_runs SET ended_at=unixepoch()*1000,web_searches=0 WHERE workspace_id=NEW.workspace_id AND canvas_id=NEW.id AND ended_at IS NULL;
END;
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

/** Exact canvas-phase authority DDL, independent of the publication marker. */
export function requireRunAuthorityShape(db: DatabaseSync): void {
  const normalize = (sql: string) => sql.trim().replace(/;$/, "").replace(/\s+/g, " ");
  for (const sql of SYNC_GRANT_SCHEMA.trim().split(/\n(?=CREATE )/)) {
    const name = /^CREATE (?:TABLE|INDEX|TRIGGER) (\w+)/.exec(sql)?.[1];
    const row = name && db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(name);
    if (!row || typeof row.sql !== "string" || normalize(row.sql) !== normalize(sql)) {
      throw new Error("incompatible canvas authority schema; rebuild from frozen input");
    }
  }
}
