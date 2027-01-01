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

export function loadDocStateWithSeq(db: CanvasDb, name: string): { state: Uint8Array; maxSeq: number } | null {
  const id = parseDocumentName(name);
  if (!id) throw new Error("invalid document name");
  const rows = db.prepare("SELECT seq, data FROM doc_updates WHERE workspace_id=? AND canvas_id=? AND subdoc_guid IS ? AND name=? ORDER BY seq")
    .all(id.workspaceId, id.canvasId, id.subdocGuid, name) as { seq: number; data: Uint8Array }[];
  return rows.length ? { state: Y.mergeUpdates(rows.map((r) => new Uint8Array(r.data))), maxSeq: Number(rows.at(-1)!.seq) } : null;
}

export function loadDocState(db: CanvasDb, name: string): Uint8Array | null {
  return loadDocStateWithSeq(db, name)?.state ?? null;
}

export function appendUpdate(db: CanvasDb, id: DocumentIdentity, update: Uint8Array): void {
  db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,?,?,?)")
    .run(id.name, id.workspaceId, id.canvasId, id.subdocGuid, update, Date.now());
}

function gcEncode(state: Uint8Array): Uint8Array {
  const doc = new Y.Doc({ gc: true });
  try {
    Y.applyUpdate(doc, state);
    if (doc.store.pendingStructs === null && doc.store.pendingDs === null) {
      const out = Y.encodeStateAsUpdate(doc);
      if (out.byteLength <= state.byteLength) return out;
    }
    return state;
  } finally { doc.destroy(); }
}

export function compactDoc(db: CanvasDb, id: DocumentIdentity, state: Uint8Array, throughSeq?: number): void {
  const compacted = gcEncode(state);
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db.prepare("SELECT seq, data FROM doc_updates WHERE workspace_id=? AND canvas_id=? AND subdoc_guid IS ? AND name=? ORDER BY seq")
      .all(id.workspaceId, id.canvasId, id.subdocGuid, id.name) as { seq: number; data: Uint8Array }[];
    if (!rows.length) { db.exec("COMMIT"); return; }
    if (rows.length === 1 && Buffer.compare(new Uint8Array(rows[0]!.data), compacted) === 0) { db.exec("COMMIT"); return; }
    if (throughSeq !== undefined) {
      db.prepare("DELETE FROM doc_updates WHERE workspace_id=? AND canvas_id=? AND subdoc_guid IS ? AND name=? AND seq <= ?")
        .run(id.workspaceId, id.canvasId, id.subdocGuid, id.name, throughSeq);
      appendUpdate(db, id, compacted);
    } else {
      const merged = gcEncode(Y.mergeUpdates([compacted, ...rows.map((r) => new Uint8Array(r.data))]));
      if (rows.length === 1 && Buffer.compare(new Uint8Array(rows[0]!.data), merged) === 0) { db.exec("COMMIT"); return; }
      db.prepare("DELETE FROM doc_updates WHERE workspace_id=? AND canvas_id=? AND subdoc_guid IS ? AND name=?")
        .run(id.workspaceId, id.canvasId, id.subdocGuid, id.name);
      appendUpdate(db, id, merged);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

export const updateCount = (db: CanvasDb, name: string): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE name = ?").get(name) as { n: number }).n;
