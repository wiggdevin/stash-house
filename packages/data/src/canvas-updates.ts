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
  return readStoredCanvasRows(name, workspaceId, canvasId, { maxBytes }).rows.map((r) => r.data);
}

/** The rows readStoredCanvasRows and readStoredCanvasUpdates read: one canvas's root document, by name. */
const ROOT_ROWS = "workspace_id=? AND canvas_id=? AND subdoc_guid IS NULL AND name=?";
const wholeBytes = (n: number, what: string) => { if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`${what} must be a whole number, not ${n}`); };

/**
 * readStoredCanvasUpdates, from a point on: the stored rows of the canvas's root document `name` numbered past
 * `afterSeq` (default 0: all of them), oldest first, each with its `seq`, and `kept`, how many rows it holds numbered
 * `afterSeq` or below. The sync server only appends rows (AUTOINCREMENT `seq`) or, compacting, deletes a document's
 * rows and appends one, so `kept` equal to the count of an earlier read up to `afterSeq` (storedCanvasRevisions) means
 * that read's rows are all still there and these were appended since. Both counts and the rows are read in one read
 * transaction, with readStoredCanvasUpdates' byte budget over the rows returned (CanvasUpdatesTooLargeError, nothing
 * returned).
 */
export function readStoredCanvasRows(name: string, workspaceId: string, canvasId: string, opts: { afterSeq?: number; maxBytes?: number } = {}): { kept: number; rows: { seq: number; data: Uint8Array }[] } {
  const afterSeq = opts.afterSeq ?? 0, maxBytes = opts.maxBytes ?? CANVAS_UPDATES_READ_MAX_BYTES;
  wholeBytes(maxBytes, "maxBytes");
  wholeBytes(afterSeq, "afterSeq");
  const db = new DatabaseSync(canvasDbPath(), { readOnly: true });
  try {
    db.exec("BEGIN");
    const kept = Number((db.prepare(`SELECT count(*) AS n FROM doc_updates WHERE ${ROOT_ROWS} AND seq<=?`).get(workspaceId, canvasId, name, afterSeq) as { n: number }).n);
    const seqs: number[] = [];
    let total = 0;
    for (const r of db.prepare(`SELECT seq, length(data) AS n FROM doc_updates WHERE ${ROOT_ROWS} AND seq>? ORDER BY seq`).iterate(workspaceId, canvasId, name, afterSeq) as Iterable<{ seq: number; n: number }>) {
      total += Number(r.n);
      if (total > maxBytes) throw new CanvasUpdatesTooLargeError(canvasId, maxBytes);
      seqs.push(Number(r.seq));
    }
    const one = db.prepare("SELECT data FROM doc_updates WHERE seq=?");
    const rows = seqs.map((seq) => {
      const r = one.get(seq) as { data: Uint8Array } | undefined;
      if (!r) throw new Error(`stored update ${seq} of canvas ${canvasId} went missing while it was read`);
      return { seq, data: new Uint8Array(r.data) };
    });
    db.exec("COMMIT");
    return { kept, rows };
  } finally { db.close(); }
}

const CANVAS_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * For every canvas of the workspace whose root document (`workspace:<workspaceId>:project:<canvasId>`) has stored
 * updates, live or soft-deleted alike (this reads only the canvas database): how many rows it holds (`count`) and the
 * highest `seq` among them (`lastSeq`). As the sync server only appends rows or, compacting, deletes a document's rows
 * and appends one, an unchanged (count, lastSeq) is the same rows. Subdocuments (`…:doc:<guid>`) are left out. One
 * read-only open and one query, which the doc_updates_workspace_name index covers; counts rows by name only (the
 * server never stores a root document's name under another canvas or as a subdocument).
 */
export function storedCanvasRevisions(workspaceId: string): Map<string, { count: number; lastSeq: number }> {
  const prefix = `workspace:${workspaceId}:project:`, out = new Map<string, { count: number; lastSeq: number }>();
  const db = new DatabaseSync(canvasDbPath(), { readOnly: true });
  try {
    for (const r of db.prepare("SELECT name, count(*) AS n, max(seq) AS last FROM doc_updates WHERE workspace_id=? GROUP BY name").iterate(workspaceId) as Iterable<{ name: string; n: number; last: number }>) {
      const name = String(r.name);
      if (!name.startsWith(prefix)) continue;
      const canvasId = name.slice(prefix.length);
      if (CANVAS_ID.test(canvasId)) out.set(canvasId, { count: Number(r.n), lastSeq: Number(r.last) });
    }
    return out;
  } finally { db.close(); }
}
