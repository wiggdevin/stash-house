import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { assertOutsideDataHome } from "@stash/data/config";
import { parseDocumentName, type DocumentIdentity } from "@stash/doc";
import * as Y from "yjs";

export type CanvasDb = DatabaseSync;
const COLS = ["seq", "name", "workspace_id", "canvas_id", "subdoc_guid", "data", "created_at"];

export function openCanvasDb(file: string): CanvasDb {
  assertOutsideDataHome(file, "canvas db");
  if (!existsSync(file)) throw new Error("missing canvas.db; bootstrap a fresh pair or apply canvas migration");
  const db = new DatabaseSync(file);
  try {
    const names = db.prepare("PRAGMA table_info(doc_updates)").all().map((c) => c.name);
    if (!COLS.every((c) => names.includes(c))) throw new Error("unmigrated canvas.db; apply canvas migration phase");
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=200;");
    return db;
  } catch (e) { db.close(); throw e; }
}

export function loadDocState(db: CanvasDb, name: string): Uint8Array | null {
  const id = parseDocumentName(name);
  if (!id) throw new Error("invalid document name");
  const rows = db.prepare("SELECT data FROM doc_updates WHERE workspace_id=? AND canvas_id=? AND subdoc_guid IS ? AND name=? ORDER BY seq")
    .all(id.workspaceId, id.canvasId, id.subdocGuid, name) as { data: Uint8Array }[];
  return rows.length ? Y.mergeUpdates(rows.map((r) => new Uint8Array(r.data))) : null;
}

export function appendUpdate(db: CanvasDb, id: DocumentIdentity, update: Uint8Array): void {
  db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,?,?,?)")
    .run(id.name, id.workspaceId, id.canvasId, id.subdocGuid, update, Date.now());
}

export function compactDoc(db: CanvasDb, id: DocumentIdentity, state: Uint8Array): void {
  const doc = new Y.Doc({ gc: true });
  let compacted = state;
  try {
    Y.applyUpdate(doc, state);
    if (doc.store.pendingStructs === null && doc.store.pendingDs === null) {
      const out = Y.encodeStateAsUpdate(doc);
      if (out.byteLength <= state.byteLength) compacted = out;
    }
  } finally { doc.destroy(); }
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db.prepare("SELECT data FROM doc_updates WHERE workspace_id=? AND name=? ORDER BY seq").all(id.workspaceId, id.name) as { data: Uint8Array }[];
    if (rows.length === 1 && Buffer.compare(new Uint8Array(rows[0]!.data), compacted) === 0) { db.exec("COMMIT"); return; }
    db.prepare("DELETE FROM doc_updates WHERE workspace_id=? AND name=?").run(id.workspaceId, id.name);
    appendUpdate(db, id, compacted);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

export const updateCount = (db: CanvasDb, name: string): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE name = ?").get(name) as { n: number }).n;
