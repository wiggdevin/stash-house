import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Store } from "./store";

/**
 * The outside-assistant ledger: per-connection daily quotas for the separately granted abilities (previews, boards,
 * board deletes, image searches) and which connection created which board. It lives in the main store, so a board, its
 * creator record, the quota it used and an undo receipt commit or roll back together, and the ledger rides the store's
 * backup.
 *
 * Additive and versioned like item-insights: plain new tables with no trigger, key or foreign key on any existing
 * table, so a release that predates the ledger opens, reads and writes the database as before and never sees them.
 * A fresh store gets them in its creation transaction; an existing one on first use (Store.ensureAssistantLedger).
 *
 * A board row records the board's own created_at: a board deleted and later re-created under the same id never matches.
 */
export const ASSISTANT_LEDGER_VERSION = "assistant-ledger-v1";

const OBJECTS: Array<[type: "table", name: string, sql: string]> = [
  ["table", "assistant_quota", `CREATE TABLE assistant_quota (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, credential_id TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0), PRIMARY KEY (workspace_id, user_id, credential_id, day, kind)
)`],
  ["table", "assistant_boards", `CREATE TABLE assistant_boards (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, board_id TEXT NOT NULL, board_created_at TEXT NOT NULL,
  credential_id TEXT NOT NULL, recorded_at TEXT NOT NULL, PRIMARY KEY (workspace_id, board_id, board_created_at)
)`],
];
/** The ledger's DDL, in order; exported so the integrator can review it and the migration tools can adopt it. */
export const ASSISTANT_LEDGER_DDL = OBJECTS.map(([, , sql]) => `${sql};`).join("\n");
export const ASSISTANT_LEDGER_DIGEST = createHash("sha256").update(ASSISTANT_LEDGER_DDL).digest("hex");
export const ASSISTANT_LEDGER_TABLES = OBJECTS.map(([, name]) => name);
const ifNotExists = (sql: string) => sql.replace(/^CREATE TABLE /, "CREATE TABLE IF NOT EXISTS ");
const norm = (sql: string) => sql.replace(" IF NOT EXISTS", "").replace(/;$/, "").replace(/\s+/g, " ").trim();

/** Every ledger table present, exactly as the migration made it, plus its receipt. */
export function hasAssistantLedgerSchema(db: DatabaseSync): boolean {
  const get = db.prepare("SELECT sql FROM sqlite_schema WHERE type=? AND name=?");
  for (const [type, name, sql] of OBJECTS) {
    const row = get.get(type, name);
    if (typeof row?.sql !== "string" || norm(row.sql) !== norm(sql)) return false;
  }
  return db.prepare("SELECT receipt_digest FROM schema_migrations WHERE version=?").get(ASSISTANT_LEDGER_VERSION)?.receipt_digest === ASSISTANT_LEDGER_DIGEST;
}

/** "none" when no ledger table or receipt exists, "full" when all exist and match, else "partial". */
export function assistantLedgerState(db: DatabaseSync): "none" | "full" | "partial" {
  const found = db.prepare(`SELECT count(*) n FROM sqlite_schema WHERE name IN (${OBJECTS.map(() => "?").join(",")})`).get(...ASSISTANT_LEDGER_TABLES)?.n;
  const receipt = db.prepare("SELECT count(*) n FROM schema_migrations WHERE version=?").get(ASSISTANT_LEDGER_VERSION)?.n;
  if (found === 0 && receipt === 0) return "none";
  return hasAssistantLedgerSchema(db) ? "full" : "partial";
}

export function verifyAssistantLedgerSchema(db: DatabaseSync): void {
  if (!hasAssistantLedgerSchema(db)) throw new Error("assistant-ledger tables or receipt missing or different");
}

/** Run inside the caller's transaction. Idempotent; refuses a same-named object that differs. */
export function applyAssistantLedgerSchema(db: DatabaseSync): void {
  const get = db.prepare("SELECT type, sql FROM sqlite_schema WHERE name=?");
  for (const [type, name, sql] of OBJECTS) {
    const row = get.get(name);
    if (row && (row.type !== type || typeof row.sql !== "string" || norm(row.sql) !== norm(sql))) throw new Error(`assistant-ledger object ${name} exists and differs; refusing`);
  }
  for (const [, , sql] of OBJECTS) db.exec(ifNotExists(sql));
  db.prepare("INSERT OR IGNORE INTO schema_migrations VALUES (?,?,?,?)").run(ASSISTANT_LEDGER_VERSION, new Date().toISOString(), ASSISTANT_LEDGER_DIGEST, "");
  verifyAssistantLedgerSchema(db);
}

// ---- rows ----

export type QuotaKind = "previews" | "boards" | "imageQueries" | "boardDeletes";
/** The UTC day a quota counts against. A reservation keeps its own day: a refund after midnight credits that day. */
export const quotaDay = (at: Date | string): string => (typeof at === "string" ? at : at.toISOString()).slice(0, 10);
const Q = "workspace_id=:workspace AND user_id=:actor AND credential_id=? AND day=? AND kind=?";

/** Takes `n` from the quota of `now`'s day; false (and nothing taken) when that would pass `cap`. */
export function takeQuota(store: Store, credentialId: string, kind: QuotaKind, cap: number, n = 1, now: Date = new Date()): boolean {
  store.ensureAssistantLedger();
  const day = quotaDay(now);
  return store.transaction(() => {
    store.prepare("INSERT OR IGNORE INTO assistant_quota (workspace_id,user_id,credential_id,day,kind) VALUES (:workspace,:actor,?,?,?)").run(credentialId, day, kind);
    return Number(store.prepare(`UPDATE assistant_quota SET used=used+? WHERE ${Q} AND used+?<=?`).run(n, credentialId, day, kind, n, cap).changes) === 1;
  });
}
/** Gives back what a call took but did not use, to the day it was taken (`takenAt`, a Date or its day). */
export function returnQuota(store: Store, credentialId: string, kind: QuotaKind, n: number, takenAt: Date | string = new Date()): void {
  if (n <= 0) return;
  store.ensureAssistantLedger();
  store.prepare(`UPDATE assistant_quota SET used=MAX(0,used-?) WHERE ${Q}`).run(n, credentialId, quotaDay(takenAt), kind);
}
export function quotaUsed(store: Store, credentialId: string, kind: QuotaKind, now: Date | string = new Date()): number {
  store.ensureAssistantLedger();
  const r = store.prepare(`SELECT used FROM assistant_quota WHERE ${Q}`).get(credentialId, quotaDay(now), kind) as { used: number } | undefined;
  return Number(r?.used ?? 0);
}

/** Notes which connection created this board row (its id and its own creation time). Call it in the create's transaction. */
export function recordAssistantBoard(store: Store, boardId: string, boardCreatedAt: string, credentialId: string, now = new Date()): void {
  // Without its creation time a board could not be told from a later board with the same id: never note it.
  if (!boardCreatedAt || !boardId || !credentialId) return;
  store.ensureAssistantLedger();
  store.prepare("INSERT OR IGNORE INTO assistant_boards (workspace_id,user_id,board_id,board_created_at,credential_id,recorded_at) VALUES (:workspace,:actor,?,?,?,?)")
    .run(boardId, boardCreatedAt, credentialId, now.toISOString());
}
/** The connection that created exactly this board row (same id and the same creation time), or null. */
export function assistantBoardCreator(store: Store, boardId: string, boardCreatedAt: string): string | null {
  store.ensureAssistantLedger();
  const r = store.prepare("SELECT credential_id FROM assistant_boards WHERE workspace_id=:workspace AND user_id=:actor AND board_id=? AND board_created_at=?")
    .get(boardId, boardCreatedAt) as { credential_id: string } | undefined;
  return r?.credential_id ?? null;
}
export function forgetAssistantBoard(store: Store, boardId: string, boardCreatedAt: string): void {
  store.ensureAssistantLedger();
  store.prepare("DELETE FROM assistant_boards WHERE workspace_id=:workspace AND user_id=:actor AND board_id=? AND board_created_at=?").run(boardId, boardCreatedAt);
}
