import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultStorePath } from "./config";
import type { StoreScope } from "@stash/schema";

/**
 * The outside-assistant ledger: per-connection daily quotas for the separately granted abilities (previews, boards,
 * image searches) and which connection created which board. It is additive and lives in its own SQLite file beside the
 * store, so no store table changes. LEDGER_SCHEMA is exported so the store's single migration phase can adopt it later.
 *
 * A board row records the board's own created_at: a board deleted and later re-created under the same id never matches.
 */
export const LEDGER_SCHEMA = `CREATE TABLE IF NOT EXISTS assistant_quota (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, credential_id TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (workspace_id, user_id, credential_id, day, kind)
);
CREATE TABLE IF NOT EXISTS assistant_boards (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, board_id TEXT NOT NULL, board_created_at TEXT NOT NULL,
  credential_id TEXT NOT NULL, recorded_at TEXT NOT NULL, PRIMARY KEY (workspace_id, board_id, board_created_at)
);`;

export type QuotaKind = "previews" | "boards" | "imageQueries" | "boardDeletes";
const KEY = Symbol.for("stash.assistant.ledger");
type Held = { path: string; db: DatabaseSync };
const held = (): { cur?: Held } => ((globalThis as typeof globalThis & { [KEY]?: { cur?: Held } })[KEY] ??= {});

export const ledgerPath = (): string => join(/*turbopackIgnore: true*/ dirname(defaultStorePath()), "assistant-ledger.db");
function db(): DatabaseSync {
  const path = ledgerPath(), h = held();
  if (h.cur?.path === path) return h.cur.db;
  h.cur?.db.close();
  mkdirSync(dirname(path), { recursive: true });
  const d = new DatabaseSync(path);
  d.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
  d.exec(LEDGER_SCHEMA);
  h.cur = { path, db: d };
  return d;
}
export const closeLedgerForTests = (): void => { const h = held(); h.cur?.db.close(); h.cur = undefined; };

const dayOf = (now: Date) => now.toISOString().slice(0, 10);

/** Takes `n` from today's quota; false (and nothing taken) when that would pass `cap`. */
export function takeQuota(scope: StoreScope, credentialId: string, kind: QuotaKind, cap: number, n = 1, now = new Date()): boolean {
  const d = db(), day = dayOf(now);
  d.prepare("INSERT OR IGNORE INTO assistant_quota (workspace_id,user_id,credential_id,day,kind) VALUES (?,?,?,?,?)").run(scope.workspaceId, scope.userId, credentialId, day, kind);
  return Number(d.prepare("UPDATE assistant_quota SET used=used+? WHERE workspace_id=? AND user_id=? AND credential_id=? AND day=? AND kind=? AND used+?<=?")
    .run(n, scope.workspaceId, scope.userId, credentialId, day, kind, n, cap).changes) === 1;
}
/** Gives back what a call took but did not use (skipped previews, a failed create). */
export function returnQuota(scope: StoreScope, credentialId: string, kind: QuotaKind, n: number, now = new Date()): void {
  if (n <= 0) return;
  db().prepare("UPDATE assistant_quota SET used=MAX(0,used-?) WHERE workspace_id=? AND user_id=? AND credential_id=? AND day=? AND kind=?")
    .run(n, scope.workspaceId, scope.userId, credentialId, dayOf(now), kind);
}
export function quotaUsed(scope: StoreScope, credentialId: string, kind: QuotaKind, now = new Date()): number {
  const r = db().prepare("SELECT used FROM assistant_quota WHERE workspace_id=? AND user_id=? AND credential_id=? AND day=? AND kind=?")
    .get(scope.workspaceId, scope.userId, credentialId, dayOf(now), kind) as { used: number } | undefined;
  return Number(r?.used ?? 0);
}

export function recordAssistantBoard(scope: StoreScope, boardId: string, boardCreatedAt: string, credentialId: string, now = new Date()): void {
  // Without its creation time a board could not be told from a later board with the same id: never note it.
  if (!boardCreatedAt || !boardId || !credentialId) return;
  db().prepare("INSERT OR IGNORE INTO assistant_boards (workspace_id,user_id,board_id,board_created_at,credential_id,recorded_at) VALUES (?,?,?,?,?,?)")
    .run(scope.workspaceId, scope.userId, boardId, boardCreatedAt, credentialId, now.toISOString());
}
/** The connection that created exactly this board (same id and the same creation time), or null. */
export function assistantBoardCreator(scope: StoreScope, boardId: string, boardCreatedAt: string): string | null {
  const r = db().prepare("SELECT credential_id FROM assistant_boards WHERE workspace_id=? AND user_id=? AND board_id=? AND board_created_at=?")
    .get(scope.workspaceId, scope.userId, boardId, boardCreatedAt) as { credential_id: string } | undefined;
  return r?.credential_id ?? null;
}
export function forgetAssistantBoard(scope: StoreScope, boardId: string, boardCreatedAt: string): void {
  db().prepare("DELETE FROM assistant_boards WHERE workspace_id=? AND user_id=? AND board_id=? AND board_created_at=?").run(scope.workspaceId, scope.userId, boardId, boardCreatedAt);
}
