/**
 * Canvas doc persistence in SQLite (node:sqlite). Each change is appended as one Yjs update the moment the server
 * sees it, so nothing is lost if the process stops before the debounced store; the debounced store then compacts a
 * doc's rows into one full-state update. Port of the `docs` table in morphic-studio-clone/server/src/db.ts.
 */
import { assertOutsideDataHome } from "@stash/data/config";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { parseDocumentName, type DocumentIdentity } from "@stash/doc";
import * as Y from "yjs";

export type CanvasDb = DatabaseSync;

export function openCanvasDb(file: string): CanvasDb {
  assertOutsideDataHome(file, "canvas db");
  if (!existsSync(file)) throw new Error("missing canvas.db; bootstrap a fresh pair or apply canvas migration");
  const db = new DatabaseSync(file);
  try {
    const columns = db.prepare("PRAGMA table_info(doc_updates)").all().map(c=>c.name);
    if (!["seq","name","workspace_id","canvas_id","subdoc_guid","data","created_at"].every(c=>columns.includes(c)))
      throw new Error("unmigrated canvas.db; apply canvas migration phase");
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=200;");
    return db;
  } catch (e) { db.close(); throw e; }
}

/** Every stored update of a doc merged into one, or null when the doc was never stored. */
export function loadDocState(db: CanvasDb, name: string): Uint8Array | null {
  const identity=parseDocumentName(name);
  if (!identity) throw new Error("invalid document name");
  const rows = db.prepare("SELECT data FROM doc_updates WHERE workspace_id=? AND canvas_id=? AND subdoc_guid IS ? AND name=? ORDER BY seq").all(identity.workspaceId,identity.canvasId,identity.subdocGuid,name) as { data: Uint8Array }[];
  if (!rows.length) return null;
  return Y.mergeUpdates(rows.map((r) => new Uint8Array(r.data)));
}

export function appendUpdate(db: CanvasDb, identity: DocumentIdentity, update: Uint8Array): void {
  db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,?,?,?)")
    .run(identity.name,identity.workspaceId,identity.canvasId,identity.subdocGuid,update,Date.now());
}

/** Replace a doc's rows with one full-state update, in one SQLite transaction. */
export function compactDoc(db: CanvasDb, identity: DocumentIdentity, state: Uint8Array): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM doc_updates WHERE workspace_id=? AND name=?").run(identity.workspaceId,identity.name);
    appendUpdate(db,identity,state);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function updateCount(db: CanvasDb, name: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE name = ?").get(name) as { n: number }).n;
}
