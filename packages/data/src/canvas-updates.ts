import { DatabaseSync } from "node:sqlite";
import { canvasDbPath } from "./config";

/**
 * The updates the sync server stored for a canvas's root document `name`, oldest first (none when it stored none). The
 * server appends each inside a write transaction on the store database, so read inside a store transaction this is
 * every update it accepted. Opens the canvas database read-only and closes it again; throws when it cannot be read
 * (a missing file included: a read-only open never creates one).
 *
 * Kept out of canvas-schema.ts, which tools/workspaces and tools/switch load straight from Node with no module
 * resolution for extensionless imports.
 */
export function readStoredCanvasUpdates(name: string, workspaceId: string, canvasId: string): Uint8Array[] {
  const db = new DatabaseSync(canvasDbPath(), { readOnly: true });
  try {
    return (db.prepare("SELECT data FROM doc_updates WHERE workspace_id=? AND canvas_id=? AND subdoc_guid IS NULL AND name=? ORDER BY seq").all(workspaceId, canvasId, name) as { data: Uint8Array }[])
      .map((r) => new Uint8Array(r.data));
  } finally { db.close(); }
}
