import type { StashItem } from "@stash/schema";
import type { Store } from "./store";

/**
 * A finished generation that was asked for without a canvas, frame or board is a draft: the chat and its own page show
 * it, library listings do not. Saving it, putting it on a board or favoriting it makes it an ordinary item. Drafts are
 * paid for, so nothing removes one but its owner. `i` is the items row.
 */
export const DRAFT_SQL = `(json_extract(i.json, '$.provenance.generation.draft') = 1
  AND NOT EXISTS (SELECT 1 FROM saves ds WHERE ds.workspace_id = i.workspace_id AND ds.item_id = i.id)
  AND NOT EXISTS (SELECT 1 FROM favorites df WHERE df.workspace_id = i.workspace_id AND df.item_id = i.id))`;

export const isDraft = (store: Store, id: string): boolean => !!store.prepare(`SELECT 1 FROM items i WHERE i.workspace_id = :workspace AND i.id = ? AND ${DRAFT_SQL}`).get(id);

/** Saves a draft to the library. Its content does not change, so its updatedAt stays (an open crop or edit goes on). An item that is no draft is returned as it is; null when there is no such item. */
export function keepItem(store: Store, id: string): StashItem | null {
  return store.transaction(() => {
    const item = store.getItem(id);
    if (!item?.provenance.generation?.draft) return item;
    const { draft: _draft, ...generation } = item.provenance.generation;
    return store.putItem({ ...item, provenance: { ...item.provenance, generation } });
  });
}
