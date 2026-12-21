import type { DatabaseSync } from "node:sqlite";
import { instanceTriggers } from "./row-instances";

export const AGENT_FIRST_SCHEMA = `
CREATE TABLE IF NOT EXISTS canvas_picks (
  workspace_id TEXT NOT NULL,
  canvas_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  part TEXT NOT NULL DEFAULT '',
  role TEXT,
  ord INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, canvas_id, item_id, part)
);
CREATE INDEX IF NOT EXISTS canvas_picks_order ON canvas_picks(workspace_id, canvas_id, ord, created_at);

CREATE TABLE IF NOT EXISTS agent_receipts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  summary TEXT NOT NULL,
  changes_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  undone_at TEXT
);
CREATE INDEX IF NOT EXISTS agent_receipts_workspace ON agent_receipts(workspace_id, scope, created_at);
CREATE INDEX IF NOT EXISTS agent_receipts_run ON agent_receipts(workspace_id, run_id, created_at);

CREATE TABLE IF NOT EXISTS trash_entries (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  restored_at TEXT
);
CREATE INDEX IF NOT EXISTS trash_entries_workspace ON trash_entries(workspace_id, entity_type, entity_id, deleted_at);

CREATE TABLE IF NOT EXISTS generation_approval_records (
  key TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  quote_json TEXT NOT NULL,
  retired_by TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS generation_approval_records_ws ON generation_approval_records(workspace_id, expires_at);

CREATE TABLE IF NOT EXISTS chrome_configs (
  workspace_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  config_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, scope_key)
);

-- Uploads an agent change still needs while it is not yet on a receipt (see uploads.ts, MEDIA_HOLD_TTL_MS).
CREATE TABLE IF NOT EXISTS media_holds (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id, path)
);
CREATE INDEX IF NOT EXISTS media_holds_path ON media_holds(workspace_id, path);

-- An undo whose store half committed and whose other half (the canvas) has not finished yet: one row per receipt,
-- written in the store half's transaction and removed when the receipt is marked undone (see receipts-store.ts).
CREATE TABLE IF NOT EXISTS agent_receipt_undo (
  workspace_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  pending_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, receipt_id)
) WITHOUT ROWID;

-- Commit evidence for journaled agent changes: change n of a run is marked in the same transaction as its write,
-- so recovery keeps only changes whose write committed (see agent-change-marks.ts).
CREATE TABLE IF NOT EXISTS agent_change_marks (
  workspace_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, run_id, n)
) WITHOUT ROWID;

-- A workspace's counter that orders its store changes and their put-backs (agent-changes.ts); the row position log is
-- numbered with it.
CREATE TABLE IF NOT EXISTS agent_change_seq (
  workspace_id TEXT NOT NULL PRIMARY KEY,
  n INTEGER NOT NULL
) WITHOUT ROWID;

-- Which row each board, item, save, kit member, canvas pick, toolbar config and favorite is (identity), and for
-- ordered rows which order change placed it (placed_by): kept by triggers on those tables (row-instances.ts). Undo
-- acts on a row only while it is the row its change recorded, and writes a row's place back only while nothing has
-- placed it since.
CREATE TABLE IF NOT EXISTS agent_row_identities (
  workspace_id TEXT NOT NULL,
  entity TEXT NOT NULL,
  row_key TEXT NOT NULL,
  identity TEXT NOT NULL,
  placed_by TEXT,
  PRIMARY KEY (workspace_id, entity, row_key)
) WITHOUT ROWID;

-- Where each save, kit member and pick sat after each write (its board, kit or canvas: group_key; its order_key;
-- identity NULL once it is gone), numbered with the workspace's change counter at the write (row-instances.ts). Undo
-- reads the rows as they were right before a change from the entries numbered below it.
CREATE TABLE IF NOT EXISTS agent_row_positions (
  workspace_id TEXT NOT NULL,
  entity TEXT NOT NULL,
  row_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  identity TEXT,
  placed_by TEXT,
  group_key TEXT,
  order_key,
  PRIMARY KEY (workspace_id, entity, row_key, seq)
) WITHOUT ROWID;

-- Set while undo writes in a workspace (row-instances.ts, quietly): the row triggers then keep placed_by.
CREATE TABLE IF NOT EXISTS agent_quiet_writes (
  workspace_id TEXT NOT NULL PRIMARY KEY,
  depth INTEGER NOT NULL
) WITHOUT ROWID;

-- How many times each canvas was put back after a soft delete (Store.restoreCanvas, the only way back). A canvas
-- deleted when a change committed and deleted now is under that same deletion only while this count is unchanged,
-- even when a later deletion got the same deleted_at stamp (agent-changes.ts, deletedCanvases).
CREATE TABLE IF NOT EXISTS canvas_restores (
  workspace_id TEXT NOT NULL,
  canvas_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, canvas_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS component_artifacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  runtime TEXT NOT NULL,
  code TEXT NOT NULL,
  css TEXT NOT NULL DEFAULT '',
  props_schema_json TEXT,
  default_props_json TEXT,
  source_item_id TEXT,
  interaction_model_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS component_artifacts_workspace ON component_artifacts(workspace_id, updated_at);
`;

function addColumn(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (cols.length > 0 && !cols.some((c) => c.name.toLowerCase() === column)) {
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    } catch (e) {
      if (!/duplicate column/i.test(String((e as Error).message))) throw e;
    }
  }
}

export function ensureAgentFirstTables(db: DatabaseSync): void {
  db.exec(AGENT_FIRST_SCHEMA);
  addColumn(db, "boards", "ord", "ord INTEGER NOT NULL DEFAULT 0");
  // agent_row_identities from 1825ed0 to 19e6b47 had no placed_by.
  addColumn(db, "agent_row_identities", "placed_by", "placed_by TEXT");
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => String(r.name)));
  db.exec(instanceTriggers((name) => tables.has(name)));
}
