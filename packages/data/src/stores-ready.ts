import { DatabaseSync } from "node:sqlite";
import { canvasDbPath, defaultStorePath, requireMediaLayout } from "./config";
import { getIdentityStore } from "./store";
import { requireCanvasPhase } from "./sync-grants";
import { STORE_PHASE_VERSION } from "./workspace-schema";

function readRow(path: string, sql: string, ...args: string[]) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
  try { return db.prepare(sql).get(...args); } finally { db.close(); }
}

/**
 * Whether this server can work from its stores: stash.db and canvas.db open, and the store folder carries the marker
 * that belongs to this stash.db. The receipt in stash.db and the canvas.db table are read through read-only handles
 * opened afresh each time, so a file that was removed, or is no longer a database, is noticed (the server's own
 * handle would not show it), and a missing one is never made. The last check is not read-only: getIdentityStore() opens
 * stash.db read-write and caches that handle for the server, or returns the one already cached. Not noticed: damage in
 * a part of a file these reads do not touch, and a stash.db swapped for another sound copy under a running server.
 */
export function storesReady(): boolean {
  try {
    const receipt = readRow(defaultStorePath(), "SELECT receipt_digest FROM schema_migrations WHERE version=?", STORE_PHASE_VERSION);
    if (!receipt) return false;
    requireMediaLayout(false, String(receipt.receipt_digest));
    readRow(canvasDbPath(), "SELECT workspace_id FROM doc_updates LIMIT 1");
    // Last, because getIdentityStore makes the stores when there are none: what every request needs of stash.db.
    requireCanvasPhase(getIdentityStore());
    return true;
  } catch { return false; }
}
