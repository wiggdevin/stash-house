import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const PERSONAL_WORKSPACE_ID = "personal";

export function personalOwnerId(db: DatabaseSync): string | null {
  const row = db.prepare(`SELECT m.user_id FROM workspace_members m JOIN users u ON u.id=m.user_id
    WHERE m.workspace_id=? AND m.role='owner' AND m.status='active' AND u.status='active'`)
    .get(PERSONAL_WORKSPACE_ID);
  return (row?.user_id as string | undefined) ?? null;
}

/** Caller holds a write transaction. An existing workspace without an active owner must be repaired explicitly. */
export function ensurePersonalOwnerRow(db: DatabaseSync, now: number): string {
  const existing = personalOwnerId(db);
  if (existing) return existing;
  if (db.prepare("SELECT 1 FROM workspaces WHERE id=?").get(PERSONAL_WORKSPACE_ID)) {
    throw new Error("personal workspace has no active owner");
  }
  const id = randomUUID();
  db.prepare("INSERT INTO users(id,created_at) VALUES (?,?)").run(id,now);
  db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES (?,'Personal',?)").run(PERSONAL_WORKSPACE_ID,now);
  db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,?,'owner',?,?)")
    .run(PERSONAL_WORKSPACE_ID,id,now,now);
  return id;
}
