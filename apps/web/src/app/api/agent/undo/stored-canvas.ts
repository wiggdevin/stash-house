import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { repoRoot } from "@stash/data/config";
import { canvasDocName, createCanvasDoc } from "@stash/doc";
import * as Y from "yjs";
import { CanvasUnavailableError } from "./canvas";

/**
 * LOCAL SHIM (Needs integrator): packages/data gets `canvasDbPath()` (apps/sync/src/config.ts's resolution, which this
 * repeats) and `storedCanvasNodeCount(workspaceId, canvasId)` reading the sync server's canvas database, so the web
 * and the sync server name one file through one function.
 *
 * How many nodes (artboards and sections) a canvas holds as the sync server stored it. The server stores every update
 * it accepts (apps/sync store.ts appendUpdate) before it applies it, inside a write transaction on the store database
 * that first checks the canvas is live (server.ts append and checked). Read inside a store transaction, which holds
 * that write lock, this is every node the canvas holds, and stays so through that transaction: a write that lands later
 * finds the canvas soft deleted, if the transaction deleted it, and is refused. A canvas the server never stored holds
 * none. Throws CanvasUnavailableError("canvas-unreachable") when the database cannot be read or its document is
 * incomplete, so the caller writes nothing.
 */
export function storedCanvasNodeCount(workspaceId: string, canvasId: string): number {
  const name = canvasDocName(workspaceId, canvasId);
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(canvasDbPathShim(), { readOnly: true });
    const rows = db.prepare("SELECT data FROM doc_updates WHERE workspace_id=? AND canvas_id=? AND subdoc_guid IS NULL AND name=? ORDER BY seq")
      .all(workspaceId, canvasId, name) as { data: Uint8Array }[];
    if (rows.length === 0) return 0;
    const doc = createCanvasDoc();
    try {
      Y.applyUpdate(doc, Y.mergeUpdates(rows.map((r) => new Uint8Array(r.data))));
      if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) throw new Error("the stored document is incomplete");
      return doc.getMap("artboards").size + doc.getMap("sections").size;
    } finally { doc.destroy(); }
  } catch (e) {
    throw new CanvasUnavailableError("canvas-unreachable", `canvas ${canvasId} could not be read as the sync server stored it to check that it is empty (${e instanceof Error ? e.message : "unreadable"}); nothing was undone`, canvasId);
  } finally { db?.close(); }
}

const canvasDbPathShim = () => process.env.STASH_CANVAS_DB ?? join(/*turbopackIgnore: true*/ repoRoot(), "data", "canvas.db");
