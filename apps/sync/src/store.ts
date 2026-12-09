/**
 * Canvas doc persistence in SQLite (node:sqlite). Each change is appended as one Yjs update the moment the server
 * sees it, so nothing is lost if the process stops before the debounced store; the debounced store then compacts a
 * doc's rows into one full-state update. Port of the `docs` table in morphic-studio-clone/server/src/db.ts.
 */
import { assertOutsideDataHome } from "@stash/data/config";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as Y from "yjs";

export type CanvasDb = DatabaseSync;

export function openCanvasDb(file: string): CanvasDb {
  if (file !== ":memory:") {
    assertOutsideDataHome(file, "canvas db");
    mkdirSync(dirname(file), { recursive: true });
  }
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS doc_updates (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      data BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS doc_updates_name ON doc_updates(name, seq);
  `);
  return db;
}

/** Every stored update of a doc merged into one, or null when the doc was never stored. */
export function loadDocState(db: CanvasDb, name: string): Uint8Array | null {
  const rows = db.prepare("SELECT data FROM doc_updates WHERE name = ? ORDER BY seq").all(name) as { data: Uint8Array }[];
  if (!rows.length) return null;
  return Y.mergeUpdates(rows.map((r) => new Uint8Array(r.data)));
}

export function appendUpdate(db: CanvasDb, name: string, update: Uint8Array): void {
  db.prepare("INSERT INTO doc_updates(name, data, created_at) VALUES (?, ?, ?)").run(name, update, Date.now());
}

/** Replace a doc's rows with one full-state update, in one SQLite transaction. */
export function compactDoc(db: CanvasDb, name: string, state: Uint8Array): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM doc_updates WHERE name = ?").run(name);
    db.prepare("INSERT INTO doc_updates(name, data, created_at) VALUES (?, ?, ?)").run(name, state, Date.now());
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function updateCount(db: CanvasDb, name: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE name = ?").get(name) as { n: number }).n;
}
