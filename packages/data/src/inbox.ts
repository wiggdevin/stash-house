import type { DatabaseSync } from "node:sqlite";
import type { Store } from "./store";
import { nowIso } from "./util";

/**
 * The inbox ("On no board") is derived, never stored: this workspace's own items with no save on any ordinary user
 * board, newest first. Any save counts, a part save included. Made items (they live on the Made board) are left out,
 * and so are items the owner dismissed. A save on a smart board (an older release or an undo may put one there) files
 * the item too: the smart board shows it as pinned. A dismissal hides an item without deleting it; it is kept across an item delete, so the delete's undo
 * brings the item back still dismissed.
 */
const READY = new WeakSet<DatabaseSync>();
function hasInboxTables(db: DatabaseSync): boolean {
  if (READY.has(db)) return true;
  const n = db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name IN ('inbox_dismissals','smart_boards')").get()?.n;
  if (n === 2) READY.add(db);
  return n === 2;
}
export const inboxReady = (store: Store): boolean => store.withInsights(hasInboxTables);

const FILED = "EXISTS (SELECT 1 FROM saves s WHERE s.workspace_id = i.workspace_id AND s.item_id = i.id)";
const MADE = "EXISTS (SELECT 1 FROM makes m WHERE m.workspace_id = i.workspace_id AND m.item_id = i.id AND m.status = 'saved')";
const DISMISSED = "EXISTS (SELECT 1 FROM inbox_dismissals d WHERE d.workspace_id = i.workspace_id AND d.item_id = i.id)";

/** Ids of the items on no user board, newest first. With `dismissed`, the dismissed ones instead (also unfiled). */
export function listUnfiledItemIds(store: Store, opts: { dismissed?: boolean } = {}): string[] {
  return listUnfiledItems(store, opts).map((r) => r.id);
}
/** Where an entry sits in the inbox order (newest first): a page continues strictly after the last one it showed. */
export interface InboxKey { createdAt: string; rowid: number }
/** The same list with each entry's position, so a page can continue after a key however the list changed since. */
export function listUnfiledItems(store: Store, opts: { dismissed?: boolean } = {}): ({ id: string } & InboxKey)[] {
  if (!inboxReady(store)) return [];
  const sql = `SELECT i.id, i.created_at, i.rowid AS rid FROM items i WHERE i.workspace_id = :workspace AND NOT ${FILED} AND NOT ${MADE} AND ${opts.dismissed ? "" : "NOT "}${DISMISSED} ORDER BY i.created_at DESC, i.rowid DESC`;
  return store.prepare(sql).all().map((r) => ({ id: String(r.id), createdAt: String(r.created_at), rowid: Number(r.rid) }));
}
/** True when `a` comes after `b` in the inbox order (older, or as old and written earlier). */
export const inboxAfter = (a: InboxKey, b: InboxKey): boolean => a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.rowid < b.rowid);

/** Hides items from the inbox. Only this workspace's own items; returns the ids it hid now (already hidden ones excluded). */
export function dismissInboxItems(store: Store, itemIds: readonly string[]): string[] {
  if (!inboxReady(store)) return [];
  return store.transaction(() => {
    const at = nowIso(), own = store.prepare("SELECT 1 FROM items WHERE workspace_id = :workspace AND id = ?");
    const put = store.prepare("INSERT INTO inbox_dismissals (workspace_id, item_id, dismissed_at) VALUES (:workspace, ?, ?) ON CONFLICT DO NOTHING");
    return [...new Set(itemIds)].filter((id) => own.get(id) && Number(put.run(id, at).changes) > 0);
  });
}
/** Undoes a dismissal; returns the ids it brought back. */
export function restoreInboxItems(store: Store, itemIds: readonly string[]): string[] {
  if (!inboxReady(store)) return [];
  return store.transaction(() => {
    const del = store.prepare("DELETE FROM inbox_dismissals WHERE workspace_id = :workspace AND item_id = ?");
    return [...new Set(itemIds)].filter((id) => Number(del.run(id).changes) > 0);
  });
}
