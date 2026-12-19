// LOCAL SHIM for the @stash/data wrapper updateItemWithChange(store, item) (see PR #5, "Needs integrator"; lane 1's
// createItemWithChange landed in e3ccc44 and replaced its twin here). It runs the plain store write and returns lane
// 1's typed change of the exact row it wrote, so an agent's item edit is undone by revertAgentChange: refused with a
// typed conflict (changed) when a person edited the item since, and written back exactly otherwise. Built from lane
// 1's exported row reader and the shared change schema. It carries no `seq`: an item row has no order key, so undo
// has no key move to order it against. Swap it for the @stash/data wrapper once it lands, and delete this file.
import { readItemRow, type Store } from "@stash/data";
import { StoreAgentChangeSchema, emptyRowDiffSet, type RowDiffSet, type StashItem, type StoreAgentChange } from "@stash/schema";

const typedChange = (action: "update_item", rows: Partial<RowDiffSet>): StoreAgentChange =>
  StoreAgentChangeSchema.parse({ v: 2, kind: "store", action, rows: { ...emptyRowDiffSet(), ...rows }, at: new Date().toISOString() });

/** store.putItem of an edit to an existing item, and the typed update_item of its row before and after. */
export function updateItemWithChange(store: Store, item: StashItem): { item: StashItem; change: StoreAgentChange } {
  return store.transaction(() => {
    const before = readItemRow(store, item.id);
    if (!before) throw new Error(`item ${item.id} is not in the store`);
    const put = store.putItem(item);
    return { item: put, change: typedChange("update_item", { items: [{ before, after: readItemRow(store, item.id)! }] }) };
  });
}
