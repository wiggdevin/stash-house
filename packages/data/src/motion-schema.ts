import { DatabaseSync } from "node:sqlite";
import { MOTION_STUDIO_LIMITS } from "@stash/schema";

/** Motion Studio tables. Made on first use, like the agent-first tables, so a store that never opens the studio never has them. */
export const MOTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS motion_projects (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  title TEXT NOT NULL,
  request TEXT NOT NULL,
  source_json TEXT NOT NULL,
  brief_json TEXT NOT NULL,
  current_revision INTEGER NOT NULL DEFAULT 0 CHECK (current_revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX IF NOT EXISTS motion_projects_recent ON motion_projects(workspace_id, updated_at);

-- What a project is for, set once when it is made. Only an Original project has a row: one without is Recreate, as every project made before this table is.
CREATE TABLE IF NOT EXISTS motion_project_modes (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode = 'original'),
  PRIMARY KEY (workspace_id, project_id),
  FOREIGN KEY (workspace_id, project_id) REFERENCES motion_projects(workspace_id, id) ON DELETE CASCADE
);
CREATE TRIGGER IF NOT EXISTS motion_project_modes_immutable BEFORE UPDATE ON motion_project_modes BEGIN SELECT RAISE(ABORT, 'a motion project keeps the kind it was made as'); END;

CREATE TABLE IF NOT EXISTS motion_measurements (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  measurement_json TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, project_id),
  FOREIGN KEY (workspace_id, project_id) REFERENCES motion_projects(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS motion_looks (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  file TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, project_id, id),
  FOREIGN KEY (workspace_id, project_id) REFERENCES motion_projects(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS motion_versions (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  parent_revision INTEGER NOT NULL CHECK (parent_revision >= 0 AND parent_revision < revision),
  spec_json TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes = length(CAST(spec_json AS BLOB)) AND bytes <= ${MOTION_STUDIO_LIMITS.maxBytes}),
  origin_json TEXT NOT NULL,
  warnings_json TEXT NOT NULL,
  uploads_json TEXT NOT NULL,
  original_footage REAL NOT NULL CHECK (original_footage BETWEEN 0 AND 1),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, project_id, revision),
  FOREIGN KEY (workspace_id, project_id) REFERENCES motion_projects(workspace_id, id) ON DELETE CASCADE
);
CREATE TRIGGER IF NOT EXISTS motion_versions_immutable BEFORE UPDATE ON motion_versions BEGIN SELECT RAISE(ABORT, 'motion versions are immutable'); END;

CREATE TABLE IF NOT EXISTS motion_scores (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  score_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, project_id, revision),
  FOREIGN KEY (workspace_id, project_id, revision) REFERENCES motion_versions(workspace_id, project_id, revision) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS motion_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  start_revision INTEGER NOT NULL CHECK (start_revision >= 0),
  base_revision INTEGER NOT NULL CHECK (base_revision >= start_revision),
  role TEXT NOT NULL CHECK (role IN ('maker', 'auditor')),
  model TEXT NOT NULL,
  selection_json TEXT,
  instruction TEXT NOT NULL,
  tools TEXT NOT NULL,
  credential_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'stopped', 'failed', 'expired')),
  created_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  ended_at INTEGER,
  calls INTEGER NOT NULL DEFAULT 0,
  max_calls INTEGER NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  max_views INTEGER NOT NULL,
  writes INTEGER NOT NULL DEFAULT 0,
  max_writes INTEGER NOT NULL,
  pages_needed TEXT NOT NULL DEFAULT '[]',
  pages_read TEXT NOT NULL DEFAULT '[]',
  frames_seen TEXT NOT NULL DEFAULT '[]',
  audit_json TEXT,
  loop_id TEXT NOT NULL,
  auditor TEXT,
  given_json TEXT,
  answers_json TEXT,
  CHECK (NOT (role = 'auditor' AND start_revision = 0)),
  CHECK (NOT (role = 'auditor' AND model LIKE 'deepseek%')),
  CHECK (auditor IS NULL OR (role = 'maker' AND auditor NOT LIKE 'deepseek%' AND auditor <> model)),
  CHECK ((status = 'running') = (ended_at IS NULL)),
  FOREIGN KEY (workspace_id, project_id) REFERENCES motion_projects(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS motion_runs_project ON motion_runs(workspace_id, project_id, created_at);

-- How often a maker may work on what its auditor finds. Only a loop that was given more than one round has a row, as none made before this table has.
CREATE TABLE IF NOT EXISTS motion_run_rounds (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  loop_id TEXT NOT NULL,
  fix_rounds INTEGER NOT NULL CHECK (fix_rounds > 1),
  PRIMARY KEY (workspace_id, project_id, loop_id),
  FOREIGN KEY (workspace_id, project_id) REFERENCES motion_projects(workspace_id, id) ON DELETE CASCADE
);
`;
const TABLES = ["motion_projects", "motion_project_modes", "motion_measurements", "motion_looks", "motion_versions", "motion_scores", "motion_runs", "motion_run_rounds"] as const;
/** A table as its columns: name, type, whether it may be empty, and its place in the key. */
const columns = (db: DatabaseSync, table: string) => new Map((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string; notnull: number; pk: number }[]).map((c) => [c.name, `${c.type} ${c.notnull} ${c.pk}`]));
let expected: Map<string, Map<string, string>> | null = null;
function shapes() {
  if (expected) return expected;
  const db = new DatabaseSync(":memory:");
  try { db.exec(MOTION_SCHEMA); return (expected = new Map(TABLES.map((t) => [t, columns(db, t)]))); } finally { db.close(); }
}
/** Tables that are there must be these ones: CREATE TABLE IF NOT EXISTS would leave another version's in place, to fail later and less clearly. */
export function ensureMotionTables(db: DatabaseSync): void {
  for (const [table, want] of shapes()) {
    const have = columns(db, table);
    if (!have.size) continue;
    const wrong = [...want].filter(([n, d]) => have.get(n) !== d).map(([n]) => (have.has(n) ? `${n} is different` : `${n} is missing`)).concat([...have.keys()].filter((n) => !want.has(n)).map((n) => `${n} is not expected`));
    if (wrong.length) throw new Error(`the Motion Studio table ${table} was made by another version of Stash House (${wrong.join(", ")}); nothing was changed`);
  }
  db.exec("SAVEPOINT motion_tables");
  try { db.exec(MOTION_SCHEMA); db.exec("RELEASE motion_tables"); } catch (e) { db.exec("ROLLBACK TO motion_tables; RELEASE motion_tables"); throw e; }
}
