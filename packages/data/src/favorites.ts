import { newFavoriteIdentity } from "./row-identity";
import type { Store } from "./store";
import { nowIso } from "./util";

export function setFavorite(store: Store, itemId: string, favorite: boolean): boolean {
  if (favorite) {
    store.assertItemReference(itemId);
    store.transaction(() => {
      const made = store.prepare("INSERT OR IGNORE INTO favorites (workspace_id, user_id, item_id, created_at) VALUES (:workspace, :actor, ?, ?)").run(itemId, nowIso());
      // A favorite made (again) is a new row: undo tells it from one the item had before by its identity (row-identity.ts).
      if (Number(made.changes) > 0) newFavoriteIdentity(store, itemId);
    });
  } else {
    store.prepare("DELETE FROM favorites WHERE workspace_id = :workspace AND user_id = :actor AND item_id = ?").run(itemId);
  }
  return favorite;
}

export const isFavorite = (store: Store, itemId: string): boolean =>
  store.prepare("SELECT 1 AS on_ FROM favorites WHERE workspace_id = :workspace AND user_id = :actor AND item_id = ?").get(itemId) !== undefined;

export const listFavoriteIds = (store: Store): string[] =>
  (store.prepare("SELECT item_id FROM favorites WHERE workspace_id = :workspace AND user_id = :actor ORDER BY created_at DESC, rowid DESC").all() as { item_id: string }[]).map((r) => r.item_id);
