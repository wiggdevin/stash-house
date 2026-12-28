import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/**
 * Inspiration collections: one additive table that older releases never read. A fresh store gets it at creation; an
 * existing one through the live switch or `migrate.mjs --phase inspiration`. A store made while the table had no receipt yet keeps its
 * rows and only gains the receipt.
 */
export const INSPIRATION_VERSION = "inspiration-v1";
const TABLE = "inspiration_collections";
const INSPIRATION_SCHEMA = `CREATE TABLE IF NOT EXISTS inspiration_collections (workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(workspace_id,id), FOREIGN KEY(workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id));`;
export const INSPIRATION_DIGEST = createHash("sha256").update(INSPIRATION_SCHEMA).digest("hex");
const norm = (sql: string) => sql.trim().replace(" IF NOT EXISTS", "").replace(/;$/, "").replace(/\s+/g, " ");

function tableMatches(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT type, sql FROM sqlite_schema WHERE name=? COLLATE NOCASE").get(TABLE);
  return row?.type === "table" && typeof row.sql === "string" && norm(row.sql) === norm(INSPIRATION_SCHEMA);
}
export function hasInspirationSchema(db: DatabaseSync): boolean {
  return tableMatches(db) && db.prepare("SELECT receipt_digest FROM schema_migrations WHERE version=?").get(INSPIRATION_VERSION)?.receipt_digest === INSPIRATION_DIGEST;
}
/** "partial" is a same-named object that differs, or a receipt without its table. A matching table with no receipt only needs applying. */
export function inspirationState(db: DatabaseSync): "none" | "full" | "partial" {
  if (hasInspirationSchema(db)) return "full";
  const receipt = db.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(INSPIRATION_VERSION);
  const object = db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? COLLATE NOCASE").get(TABLE);
  return receipt || (object && !tableMatches(db)) ? "partial" : "none";
}
export function verifyInspirationSchema(db: DatabaseSync): void {
  if (!hasInspirationSchema(db)) throw new Error("inspiration table or receipt missing or different");
}
/** Run inside the caller's transaction. Idempotent; refuses a same-named object that differs. */
export function applyInspirationSchema(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? COLLATE NOCASE").get(TABLE) && !tableMatches(db)) throw new Error(`${TABLE} exists and differs; refusing`);
  db.exec(INSPIRATION_SCHEMA);
  db.prepare("INSERT OR IGNORE INTO schema_migrations VALUES (?,?,?,?)").run(INSPIRATION_VERSION, new Date().toISOString(), INSPIRATION_DIGEST, "");
  verifyInspirationSchema(db);
}
