import { DatabaseSync } from "node:sqlite";
import { canvasDbPath } from "./config";

/** The most bytes of stored updates readStoredCanvasUpdates returns for one canvas unless told otherwise (64 MiB). */
export const CANVAS_UPDATES_READ_MAX_BYTES = 64 * 1024 * 1024;

/** A canvas's stored updates come to more than the read was allowed: nothing is returned, never a part of them. */
export class CanvasUpdatesTooLargeError extends Error {
  override readonly name = "CanvasUpdatesTooLargeError";
  readonly code = "ERR_STASH_CANVAS_UPDATES_TOO_LARGE";
  readonly status = 413;
  constructor(readonly canvasId: string, readonly maxBytes: number) {
    super(`the stored updates of canvas ${canvasId} come to more than ${maxBytes} bytes; none were read`);
  }
}

/**
 * The updates the sync server stored for a canvas's root document `name`, oldest first (none when it stored none). The
 * server appends each inside a write transaction on the store database, so read inside a store transaction this is
 * every update it accepted. Opens the canvas database read-only and closes it again; throws when it cannot be read
 * (a missing file included: a read-only open never creates one).
 *
 * At most `maxBytes` in all: the sizes are summed first, from SQLite's record headers, one row at a time, and a
 * canvas past the budget throws CanvasUpdatesTooLargeError before any update is loaded. Both reads run in one read
 * transaction, so an update appended in between is not half counted.
 *
 * Kept out of canvas-schema.ts, which tools/workspaces and tools/switch load straight from Node with no module
 * resolution for extensionless imports.
 */
export function readStoredCanvasUpdates(name: string, workspaceId: string, canvasId: string, maxBytes: number = CANVAS_UPDATES_READ_MAX_BYTES): Uint8Array[] {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError(`maxBytes must be a whole number of bytes, not ${maxBytes}`);
  const db = new DatabaseSync(canvasDbPath(), { readOnly: true });
  try {
    db.exec("BEGIN");
    const where = "workspace_id=? AND canvas_id=? AND subdoc_guid IS NULL AND name=?";
    const seqs: number[] = [];
    let total = 0;
    for (const r of db.prepare(`SELECT seq, length(data) AS n FROM doc_updates WHERE ${where} ORDER BY seq`).iterate(workspaceId, canvasId, name) as Iterable<{ seq: number; n: number }>) {
      total += Number(r.n);
      if (total > maxBytes) throw new CanvasUpdatesTooLargeError(canvasId, maxBytes);
      seqs.push(Number(r.seq));
    }
    const one = db.prepare("SELECT data FROM doc_updates WHERE seq=?");
    const out = seqs.map((seq) => {
      const r = one.get(seq) as { data: Uint8Array } | undefined;
      if (!r) throw new Error(`stored update ${seq} of canvas ${canvasId} went missing while it was read`);
      return new Uint8Array(r.data);
    });
    db.exec("COMMIT");
    return out;
  } finally { db.close(); }
}
