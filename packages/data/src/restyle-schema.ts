import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/**
 * Restyle sets: one additive table that older releases never read. A fresh store gets it at creation; an existing one
 * through `migrate.mjs --phase restyle`. It has a phase of its own, so the inspiration phase keeps its digest.
 */
export const RESTYLE_VERSION = "restyle-v1";
const TABLE = "restyle_sets";
const RESTYLE_SCHEMA = `CREATE TABLE IF NOT EXISTS restyle_sets (workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(workspace_id,id), FOREIGN KEY(workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id));`;
export const RESTYLE_DIGEST = createHash("sha256").update(RESTYLE_SCHEMA).digest("hex");
const norm = (sql: string) => sql.trim().replace(" IF NOT EXISTS", "").replace(/;$/, "").replace(/\s+/g, " ");

function tableMatches(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT type, sql FROM sqlite_schema WHERE name=?").get(TABLE);
  return row?.type === "table" && typeof row.sql === "string" && norm(row.sql) === norm(RESTYLE_SCHEMA);
}
export function hasRestyleSchema(db: DatabaseSync): boolean {
  return tableMatches(db) && db.prepare("SELECT receipt_digest FROM schema_migrations WHERE version=?").get(RESTYLE_VERSION)?.receipt_digest === RESTYLE_DIGEST;
}
export function verifyRestyleSchema(db: DatabaseSync): void {
  if (!hasRestyleSchema(db)) throw new Error("restyle table or receipt missing or different");
}
/** Run inside the caller's transaction. Idempotent; refuses a same-named object that differs. */
export function applyRestyleSchema(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(TABLE) && !tableMatches(db)) throw new Error(`${TABLE} exists and differs; refusing`);
  db.exec(RESTYLE_SCHEMA);
  db.prepare("INSERT OR IGNORE INTO schema_migrations VALUES (?,?,?,?)").run(RESTYLE_VERSION, new Date().toISOString(), RESTYLE_DIGEST, "");
  verifyRestyleSchema(db);
}
