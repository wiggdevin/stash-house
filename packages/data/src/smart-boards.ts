import type { DatabaseSync } from "node:sqlite";
import type { Board } from "@stash/schema";
import type { Store } from "./store";
import { blobToEmbedding, embeddingToBlob } from "./item-insights";
import { nowIso } from "./util";

/**
 * Smart boards: an ordinary `boards` row whose contents are a stored rule, evaluated on read (the web app owns the rule
 * shape and its evaluation; this module stores it as text). The rule row is bound to its board row by `created_at`,
 * which this release keeps unique per board id (createBoard never reuses the instant of an earlier board of that id):
 * a board made again under the same id is an ordinary board, and a board deletion that is undone (which puts back the
 * exact board row) is the smart board again. A release that predates smart boards sees an ordinary, empty board.
 *
 * Manual order, merge and saving into a smart board are refused here, in the data layer, so every caller (routes,
 * extension, assistant, agent tools) gets the same answer. Undo of an earlier change or an older release may still put
 * a save on one: on read such a save counts as a pin (shown, counted, filed for the inbox), and its row is kept.
 *
 * Every rule or pick edit moves the board's `updated_at` strictly past every smart board's in the workspace, so it is
 * a monotonic revision even within one millisecond (read caches key on it, smartInputsStamp).
 */
export class SmartBoardError extends Error {
  override readonly name = "SmartBoardError";
  readonly status = 409;
  readonly code = "smart_board";
}
export const isSmartBoardError = (e: unknown): e is SmartBoardError => e instanceof SmartBoardError;
export const SMART_REFUSALS = {
  save: "This is a smart board: it fills itself from its rule. Pin the item to the board instead of saving it here.",
  reorder: "This is a smart board: its order comes from its rule, so it cannot be reordered by hand.",
  merge: "Smart boards cannot be merged. Edit the rule, or pin the items you want, instead.",
  duplicate: "Smart boards cannot be duplicated yet. Create a new smart board with the same rule instead.",
} as const;

type Row = Record<string, unknown>;
const READY = new WeakSet<DatabaseSync>();
/** Whether the smart-board tables exist on this connection (the item-insights migration added them). */
export function hasSmartBoardTables(db: DatabaseSync): boolean {
  if (READY.has(db)) return true;
  const n = db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name IN ('smart_boards','smart_board_picks')").get()?.n;
  if (n === 2) READY.add(db);
  return n === 2;
}
const LIVE = "SELECT sb.* FROM smart_boards sb JOIN boards b ON b.workspace_id=sb.workspace_id AND b.id=sb.board_id AND b.created_at=sb.board_created_at";

/**
 * The `created_at` a new board with this id gets: `now`, or just after an earlier smart board of the same id when that
 * fell on the same instant or later, so the new board never takes over its rule. For Store.createBoard.
 */
export function freshBoardCreatedAt(db: DatabaseSync, workspaceId: string, boardId: string, now: string): string {
  if (!hasSmartBoardTables(db)) return now;
  const prior = db.prepare("SELECT board_created_at t FROM smart_boards WHERE workspace_id=? AND board_id=?").get(workspaceId, boardId)?.t;
  return typeof prior === "string" && prior >= now ? afterIso(prior) : now;
}
const afterIso = (iso: string) => new Date(Date.parse(iso) + 1).toISOString();
/** A smart-board revision instant: now, or 1 ms past the newest in the workspace. */
function nextSmartAt(store: Store): string {
  const now = nowIso(), last = (store.prepare("SELECT MAX(updated_at) t FROM smart_boards WHERE workspace_id=:workspace").get() as Row).t;
  return typeof last === "string" && last >= now ? afterIso(last) : now;
}

/** Store-free check for Store's own guards (store.ts cannot import this module's Store-typed helpers). */
export function isSmartBoardRow(db: DatabaseSync, workspaceId: string, boardId: string): boolean {
  if (!hasSmartBoardTables(db)) return false;
  return !!db.prepare(`${LIVE} WHERE sb.workspace_id=? AND sb.board_id=?`).get(workspaceId, boardId);
}
export function assertNotSmart(db: DatabaseSync, workspaceId: string, boardId: string, what: keyof typeof SMART_REFUSALS): void {
  if (isSmartBoardRow(db, workspaceId, boardId)) throw new SmartBoardError(SMART_REFUSALS[what]);
}

export interface SmartBoardRecord { boardId: string; ruleJson: string; vector: Float32Array | null; vectorKey: string | null; updatedAt: string }
const toRecord = (r: Row): SmartBoardRecord => ({
  boardId: String(r.board_id), ruleJson: String(r.rule_json), vector: blobToEmbedding(r.vector), vectorKey: r.vector_key == null ? null : String(r.vector_key), updatedAt: String(r.updated_at),
});

export const smartBoardsReady = (store: Store): boolean => store.withInsights(hasSmartBoardTables);
export function readSmartBoard(store: Store, boardId: string): SmartBoardRecord | null {
  if (!smartBoardsReady(store)) return null;
  const r = store.prepare(`${LIVE} WHERE sb.workspace_id=:workspace AND sb.board_id=?`).get(boardId) as Row | undefined;
  return r ? toRecord(r) : null;
}
export function readSmartBoards(store: Store): Map<string, SmartBoardRecord> {
  if (!smartBoardsReady(store)) return new Map();
  return new Map((store.prepare(`${LIVE} WHERE sb.workspace_id=:workspace`).all() as Row[]).map((r) => [String(r.board_id), toRecord(r)]));
}

/** Creates the board row and its rule in one transaction. Picks left from an earlier board of the same id are cleared. */
export function createSmartBoard(store: Store, input: Parameters<Store["createBoard"]>[0], ruleJson: string): Board {
  if (!smartBoardsReady(store)) throw new SmartBoardError("smart boards need the item-insights migration");
  return store.transaction(() => {
    const board = store.createBoard(input), created = String((store.prepare("SELECT created_at FROM boards WHERE workspace_id=:workspace AND id=?").get(board.id) as Row).created_at);
    store.prepare("DELETE FROM smart_board_picks WHERE workspace_id=:workspace AND board_id=?").run(board.id);
    store.prepare("INSERT INTO smart_boards (workspace_id, board_id, board_created_at, rule_json, vector, vector_key, updated_at) VALUES (:workspace, ?, ?, ?, NULL, NULL, ?) ON CONFLICT(workspace_id, board_id) DO UPDATE SET board_created_at=excluded.board_created_at, rule_json=excluded.rule_json, vector=NULL, vector_key=NULL, updated_at=excluded.updated_at")
      .run(board.id, created, ruleJson, nextSmartAt(store));
    return board;
  });
}

/** Replaces the rule. Pins and excludes are kept. The stored query vector is dropped unless `keepVector`. */
export function updateSmartRule(store: Store, boardId: string, ruleJson: string, keepVector: boolean): SmartBoardRecord | null {
  return store.transaction(() => {
    if (!readSmartBoard(store, boardId)) return null;
    const now = nextSmartAt(store);
    store.prepare(`UPDATE smart_boards SET rule_json=?, updated_at=?${keepVector ? "" : ", vector=NULL, vector_key=NULL"} WHERE workspace_id=:workspace AND board_id=?`).run(ruleJson, now, boardId);
    store.prepare("UPDATE boards SET updated_at=? WHERE workspace_id=:workspace AND id=?").run(now, boardId);
    return readSmartBoard(store, boardId);
  });
}

/** Stores the embedding of the rule's semantic text, only if the rule is still the one it was made for. */
export function setSmartVector(store: Store, boardId: string, forRuleJson: string, vector: ArrayLike<number>, key: string): boolean {
  if (!smartBoardsReady(store)) return false;
  return Number(store.prepare("UPDATE smart_boards SET vector=?, vector_key=? WHERE workspace_id=:workspace AND board_id=? AND rule_json=?").run(embeddingToBlob(vector), key, boardId, forRuleJson).changes) > 0;
}

export type SmartPickMode = "pin" | "exclude";
export interface SmartPick { itemId: string; mode: SmartPickMode; at: string }
/** Pins (in the order they were pinned) and excludes of one smart board. */
export function readSmartPicks(store: Store, boardId: string): SmartPick[] {
  if (!smartBoardsReady(store)) return [];
  return (store.prepare("SELECT item_id, mode, at FROM smart_board_picks WHERE workspace_id=:workspace AND board_id=? ORDER BY seq").all(boardId) as Row[])
    .map((r) => ({ itemId: String(r.item_id), mode: r.mode === "exclude" ? "exclude" : "pin", at: String(r.at) }));
}
/** Pins, excludes or (mode null) clears one item on a smart board. False when the board is not a smart board. */
export function setSmartPick(store: Store, boardId: string, itemId: string, mode: SmartPickMode | null): boolean {
  return store.transaction(() => {
    if (!readSmartBoard(store, boardId)) return false;
    if (mode === null) store.prepare("DELETE FROM smart_board_picks WHERE workspace_id=:workspace AND board_id=? AND item_id=?").run(boardId, itemId);
    else {
      const seq = Number((store.prepare("SELECT COALESCE(MAX(seq), 0) + 1 n FROM smart_board_picks WHERE workspace_id=:workspace AND board_id=?").get(boardId) as Row).n);
      store.prepare("INSERT INTO smart_board_picks (workspace_id, board_id, item_id, mode, at, seq) VALUES (:workspace, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, board_id, item_id) DO UPDATE SET mode=excluded.mode, at=excluded.at, seq=excluded.seq")
        .run(boardId, itemId, mode, nowIso(), seq);
    }
    // The board row moves too, as for a rule edit: a deletion preview is confirmed against it.
    const now = nextSmartAt(store);
    store.prepare("UPDATE smart_boards SET updated_at=? WHERE workspace_id=:workspace AND board_id=?").run(now, boardId);
    store.prepare("UPDATE boards SET updated_at=? WHERE workspace_id=:workspace AND id=?").run(now, boardId);
    return true;
  });
}

/**
 * What a smart board's contents depend on in this store, beyond the insights revision: items, rules, picks (each edit
 * moves the monotonic `updated_at`), saves left on smart boards, and boards. Cheap enough to read on every listing; a
 * read cache keys on it.
 */
export function smartInputsStamp(store: Store): string {
  const items = store.prepare("SELECT count(*) n, COALESCE(MAX(updated_at), '') u, COALESCE(SUM(length(json)), 0) l FROM items WHERE workspace_id=:workspace").get() as Row;
  const base = `${items.n}|${items.u}|${items.l}`;
  if (!smartBoardsReady(store)) return base;
  const rules = store.prepare("SELECT COALESCE(group_concat(board_id || ':' || board_created_at || ':' || updated_at || ':' || (vector IS NULL) || ':' || COALESCE(vector_key, ''), ','), '') r FROM smart_boards WHERE workspace_id=:workspace").get() as Row;
  const stray = store.prepare("SELECT COALESCE(group_concat(s.id || ':' || s.ord, ','), '') r FROM saves s JOIN smart_boards sb ON sb.workspace_id=s.workspace_id AND sb.board_id=s.board_id WHERE s.workspace_id=:workspace").get() as Row;
  const boards = store.prepare("SELECT count(*) n, COALESCE(MAX(created_at), '') c, COALESCE(MAX(updated_at), '') u FROM boards WHERE workspace_id=:workspace").get() as Row;
  return `${base}|${rules.r}|${stray.r}|${boards.n}|${boards.c}|${boards.u}`;
}
