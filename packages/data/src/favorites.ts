/**
 * Favourites repository (owner: Agent-C). Rows live in the `favorites` table (AGENT_LAYER_SCHEMA in store.ts).
 * One flag per (user, item); library and user items alike. Never touches the data home.
 * Item ids are not checked here: the routes check that an item exists before they set a flag, and readers skip ids
 * that no longer resolve (a deleted user item keeps its row until it is cleared).
 */
import type { Store } from "./store";

/**
 * Set or clear the flag; idempotent. Returns the new state. Setting a flag that is already on keeps its original
 * time, so a repeated PUT does not move the item to the top of the list.
 */
export function setFavorite(store: Store, itemId: string, favorite: boolean): boolean {
  if (favorite) {
    store.assertItemReference(itemId);
    store
      .prepare("INSERT OR IGNORE INTO favorites (workspace_id, user_id, item_id, created_at) VALUES (:workspace, :actor, ?, ?)")
      .run(itemId, new Date().toISOString());
  } else {
    store.prepare("DELETE FROM favorites WHERE workspace_id = :workspace AND user_id = :actor AND item_id = ?").run(itemId);
  }
  return favorite;
}

export function isFavorite(store: Store, itemId: string): boolean {
  return store.prepare("SELECT 1 AS on_ FROM favorites WHERE workspace_id = :workspace AND user_id = :actor AND item_id = ?").get(itemId) !== undefined;
}

/** Every favourite item id of the user, newest first (rowid breaks ties inside one millisecond). */
export function listFavoriteIds(store: Store): string[] {
  const rows = store
    .prepare("SELECT item_id FROM favorites WHERE workspace_id = :workspace AND user_id = :actor ORDER BY created_at DESC, rowid DESC")
    .all() as { item_id: string }[];
  return rows.map((r) => r.item_id);
}
