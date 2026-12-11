/** Additive migration; old releases keep reading/writing generation_jobs unchanged. */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const GENERATION_FOLLOW_VERSION = "generation-follow-v1";
export const GENERATION_FOLLOW_SCHEMA = `
CREATE TABLE IF NOT EXISTS generation_follow (
  workspace_id TEXT NOT NULL, requester_id TEXT NOT NULL, job_id TEXT NOT NULL,
  context_json TEXT NOT NULL,
  PRIMARY KEY (workspace_id, requester_id, job_id),
  FOREIGN KEY (workspace_id, requester_id, job_id)
    REFERENCES generation_jobs(workspace_id, requester_id, id) ON DELETE CASCADE
);`;
export const GENERATION_FOLLOW_DIGEST = createHash("sha256").update(GENERATION_FOLLOW_SCHEMA).digest("hex");

function verifyTable(db: DatabaseSync): void {
  const normalized = (sql: string) => sql.trim().replace(" IF NOT EXISTS", "").replace(/;$/, "").replace(/\s+/g, " ");
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE name='generation_follow' AND type='table'").get();
  if (typeof row?.sql !== "string" || normalized(row.sql) !== normalized(GENERATION_FOLLOW_SCHEMA))
    throw new Error("generation-follow table differs from migration");
}

export function verifyGenerationFollowSchema(db: DatabaseSync): void {
  verifyTable(db);
  const row = db.prepare("SELECT receipt_digest FROM schema_migrations WHERE version=?").get(GENERATION_FOLLOW_VERSION);
  if (row?.receipt_digest !== GENERATION_FOLLOW_DIGEST) throw new Error("generation-follow receipt missing or different");
}

/** Caller owns the transaction. Used for fresh databases and the offline migration runner. */
export function applyGenerationFollowSchema(db: DatabaseSync): void {
  db.exec(GENERATION_FOLLOW_SCHEMA);
  verifyTable(db);
  db.prepare("INSERT OR IGNORE INTO schema_migrations VALUES (?,?,?,?)")
    .run(GENERATION_FOLLOW_VERSION, new Date().toISOString(), GENERATION_FOLLOW_DIGEST, "");
}
