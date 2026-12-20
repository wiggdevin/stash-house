import type { Store } from "./store";

/**
 * What undo knows about the order of saves, kit members and canvas picks beyond their keys (agent-changes.ts):
 * - `agent_undo_key_moves`: order keys an undo moved a row to, off the key it wrote back (a pick's `ord` as text).
 * - `agent_row_arrivals`: when a row arrived on its board, kit or canvas (a pick), as the workspace's latest change
 *   number then.
 *
 * Store writes call these. A person's reorder (store.moveSave, which also re-keys every save on a board whose keys
 * tie, and PickStore.reorder) ends the key-move history of each row it moves; an agent's own forward write keeps it,
 * because undoing that write puts the row back on the key the history ends at. A row added on a key used before does
 * not follow the earlier row's moves (see noteArrivals).
 */
export type OrderEntity = "save" | "membership" | "pick";

const keeping = new WeakMap<Store, number>();

/** Runs an agent change's forward write without ending the key-move history of the rows it reorders. */
export function keepingOrderHistory<T>(store: Store, fn: () => T): T {
  keeping.set(store, (keeping.get(store) ?? 0) + 1);
  try { return fn(); } finally {
    const n = (keeping.get(store) ?? 1) - 1;
    if (n > 0) keeping.set(store, n); else keeping.delete(store);
  }
}

/** The row keys as one JSON array, so each write below is one statement however many rows a merge or batch touches. */
const keysJson = (rowKeys: readonly string[]): string => JSON.stringify([...new Set(rowKeys)]);

function dropKeyMoves(store: Store, entity: OrderEntity, rowKeys: readonly string[]): void {
  store.ensureAgentFirstTables();
  store.prepare("DELETE FROM agent_undo_key_moves WHERE workspace_id=:workspace AND entity=? AND row_key IN (SELECT value FROM json_each(?))").run(entity, keysJson(rowKeys));
}

/** These rows' order keys were rewritten by something other than an agent change or its undo: undo no longer reads them through earlier moves. */
export function forgetOrderHistory(store: Store, entity: OrderEntity, rowKeys: readonly string[]): void {
  if (rowKeys.length && !keeping.has(store)) dropKeyMoves(store, entity, rowKeys);
}

/**
 * An undo of change `seq` wrote these rows' order keys back: the moves later undos recorded for them (numbered past
 * `seq`) described keys that are gone now, so they would break the history an earlier change follows back. A change
 * without a number cannot tell which moves came after it (a put-back stored before put-backs carried their order
 * history is one), so it leaves them all: deleting them would lose the history of earlier changes.
 */
export function forgetMovesSince(store: Store, entity: OrderEntity, rowKeys: readonly string[], seq: number | undefined): void {
  if (!rowKeys.length || seq === undefined) return;
  store.ensureAgentFirstTables();
  store.prepare("DELETE FROM agent_undo_key_moves WHERE workspace_id=:workspace AND entity=? AND row_key IN (SELECT value FROM json_each(?)) AND seq>?")
    .run(entity, keysJson(rowKeys), seq);
}

/**
 * Rows just inserted on their board, kit or canvas (not put back by an undo): numbered with the workspace's latest
 * change, so undo of an earlier change places its restored rows before them.
 *
 * A kit member's or pick's key can be used again after its row was removed. The new row does not take over the key
 * moves recorded for the earlier one: undo follows only moves numbered after the current row's arrival (planRevert).
 * Those moves are kept, not deleted, so when an undo puts the earlier row back with its own arrival (the change's
 * `arrivals`), its history is followed again.
 */
export function noteArrivals(store: Store, entity: OrderEntity, rowKeys: readonly string[]): void {
  if (!rowKeys.length) return;
  store.ensureAgentFirstTables();
  // `WHERE true` keeps SQLite from reading the upsert's ON CONFLICT as a join constraint of the SELECT.
  store.prepare(
    "INSERT INTO agent_row_arrivals (workspace_id, entity, row_key, after_seq) " +
    "SELECT :workspace, ?, value, COALESCE((SELECT n FROM agent_change_seq WHERE workspace_id=:workspace), 0) FROM json_each(?) WHERE true " +
    "ON CONFLICT(workspace_id, entity, row_key) DO UPDATE SET after_seq=excluded.after_seq",
  ).run(entity, keysJson(rowKeys));
}

/**
 * A favorite just made (setFavorite): numbered like the rows above, so a put-back that knew the favorite an item had
 * at its undo tells it from one made again since (agent-changes.ts, knownDependents). The row key is
 * `userId\0itemId`; the user is the store's actor.
 */
export function noteFavoriteArrival(store: Store, itemId: string): void {
  store.ensureAgentFirstTables();
  store.prepare(
    "INSERT INTO agent_row_arrivals (workspace_id, entity, row_key, after_seq) " +
    "VALUES (:workspace, 'favorite', :actor || char(0) || ?, COALESCE((SELECT n FROM agent_change_seq WHERE workspace_id=:workspace), 0)) " +
    "ON CONFLICT(workspace_id, entity, row_key) DO UPDATE SET after_seq=excluded.after_seq",
  ).run(itemId);
}

/** One row's order history: its key moves, oldest first, and its arrival record (null for none). */
export interface RowOrderHistory { moves: { seq: number; fromKey: string; toKey: string }[]; arrival: number | null }

/**
 * The order history of these rows now, by row key (rows with neither moves nor an arrival record included, as empty).
 * With `upTo`, only the moves numbered up to it.
 */
export function readOrderHistory(store: Store, entity: OrderEntity, rowKeys: readonly string[], upTo?: number): Map<string, RowOrderHistory> {
  const out = new Map<string, RowOrderHistory>(rowKeys.map((k) => [k, { moves: [], arrival: null }]));
  if (!rowKeys.length) return out;
  store.ensureAgentFirstTables();
  const keys = keysJson(rowKeys);
  for (const r of store.prepare("SELECT row_key, seq, from_key, to_key FROM agent_undo_key_moves WHERE workspace_id=:workspace AND entity=? AND row_key IN (SELECT value FROM json_each(?)) AND seq<=? ORDER BY row_key, seq")
    .all(entity, keys, upTo ?? Number.MAX_SAFE_INTEGER) as Record<string, unknown>[]) out.get(String(r.row_key))!.moves.push({ seq: Number(r.seq), fromKey: String(r.from_key), toKey: String(r.to_key) });
  for (const r of store.prepare("SELECT row_key, after_seq FROM agent_row_arrivals WHERE workspace_id=:workspace AND entity=? AND row_key IN (SELECT value FROM json_each(?))")
    .all(entity, keys) as Record<string, unknown>[]) out.get(String(r.row_key))!.arrival = Number(r.after_seq);
  return out;
}

/**
 * Gives each row the order history listed for it (a put-back's `orderHistory`): its key moves numbered up to `upTo`
 * (all of them without it) are replaced by these, later ones kept, and its arrival record is set to this one, or
 * removed for null. One statement per table and kind of write.
 */
export function restoreOrderHistory(store: Store, entries: readonly ({ entity: OrderEntity; rowKey: string } & RowOrderHistory)[], upTo?: number): void {
  if (!entries.length) return;
  store.ensureAgentFirstTables();
  const all = JSON.stringify(entries.map((e) => [e.entity, e.rowKey]));
  const moves = JSON.stringify(entries.flatMap((e) => e.moves.map((m) => [e.entity, e.rowKey, m.seq, m.toKey, m.fromKey])));
  const arrivals = JSON.stringify(entries.filter((e) => e.arrival !== null).map((e) => [e.entity, e.rowKey, e.arrival]));
  store.prepare("DELETE FROM agent_undo_key_moves WHERE workspace_id=:workspace AND (entity, row_key) IN (SELECT value->>0, value->>1 FROM json_each(?)) AND seq<=?")
    .run(all, upTo ?? Number.MAX_SAFE_INTEGER);
  store.prepare("INSERT INTO agent_undo_key_moves (workspace_id, entity, row_key, seq, to_key, from_key) SELECT :workspace, value->>0, value->>1, value->>2, value->>3, value->>4 FROM json_each(?)").run(moves);
  store.prepare("DELETE FROM agent_row_arrivals WHERE workspace_id=:workspace AND (entity, row_key) IN (SELECT value->>0, value->>1 FROM json_each(?))").run(all);
  store.prepare("INSERT INTO agent_row_arrivals (workspace_id, entity, row_key, after_seq) SELECT :workspace, value->>0, value->>1, value->>2 FROM json_each(?)").run(arrivals);
}
