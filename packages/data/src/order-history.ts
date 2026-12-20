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
 * without a number predates every move, so all of the rows' moves go.
 */
export function forgetMovesSince(store: Store, entity: OrderEntity, rowKeys: readonly string[], seq: number | undefined): void {
  if (!rowKeys.length) return;
  store.ensureAgentFirstTables();
  store.prepare("DELETE FROM agent_undo_key_moves WHERE workspace_id=:workspace AND entity=? AND row_key IN (SELECT value FROM json_each(?)) AND seq>?")
    .run(entity, keysJson(rowKeys), seq ?? -1);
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
