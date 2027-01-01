import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { applySchemaObjects, schemaObjectsMatch, type SchemaObject } from "./util.ts";

/**
 * Restyle sets: one additive table that older releases never read. A fresh store gets it at creation; an existing one
 * through `migrate.mjs --phase restyle`. It has a phase of its own, so the inspiration phase keeps its digest.
 */
export const RESTYLE_VERSION = "restyle-v1";
const TABLE = "restyle_sets";
const RESTYLE_SCHEMA = `CREATE TABLE IF NOT EXISTS ${TABLE} (workspace_id TEXT NOT NULL, `
  + "user_id TEXT NOT NULL, id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, "
  + "body TEXT NOT NULL, PRIMARY KEY(workspace_id,id), "
  + "FOREIGN KEY(workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id));";
const OBJECTS: readonly SchemaObject[] = [["table", TABLE, RESTYLE_SCHEMA]];
export const RESTYLE_DIGEST = createHash("sha256").update(RESTYLE_SCHEMA).digest("hex");

export function hasRestyleSchema(db: DatabaseSync): boolean {
  if (!schemaObjectsMatch(db, OBJECTS)) return false;
  const row = db.prepare("SELECT receipt_digest FROM schema_migrations WHERE version=?").get(RESTYLE_VERSION);
  return row?.receipt_digest === RESTYLE_DIGEST;
}
export function verifyRestyleSchema(db: DatabaseSync): void {
  if (!hasRestyleSchema(db)) throw new Error("restyle table or receipt missing or different");
}
/** Run inside the caller's transaction. Idempotent; refuses a same-named object that differs. */
export function applyRestyleSchema(db: DatabaseSync): void {
  applySchemaObjects(db, OBJECTS, RESTYLE_VERSION, RESTYLE_DIGEST, "restyle");
  verifyRestyleSchema(db);
}
