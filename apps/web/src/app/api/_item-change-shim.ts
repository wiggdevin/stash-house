// LOCAL SHIM for two @stash/data wrappers asked of lane 1 this round (see PR #5, "Needs integrator"):
//   createItemWithChange(store, item, boardId) and updateItemWithChange(store, item).
// Each runs the plain store write and returns lane 1's typed change of the exact rows it wrote, so an agent's item
// create or edit is undone by revertAgentChange: refused with typed conflicts (changed, dependents_added) when a
// person edited the item or pointed something at it since, and written back exactly otherwise. Built here from
// lane 1's exported row readers and the shared change schema; swap these for the @stash/data wrappers once they
// land, and delete this file.
import { readItemRow, readSaveRow, type Store } from "@stash/data";
import { StoreAgentChangeSchema, emptyRowDiffSet, type RowDiffSet, type StashItem, type StoreAgentChange } from "@stash/schema";

const typedChange = (action: "create_item" | "update_item", rows: Partial<RowDiffSet>): StoreAgentChange =>
  StoreAgentChangeSchema.parse({ v: 2, kind: "store", action, rows: { ...emptyRowDiffSet(), ...rows }, at: new Date().toISOString() });

/** store.putItem of a new item, plus its save on `boardId` when given, and the typed create_item of both rows. */
export function createItemWithChange(store: Store, item: StashItem, boardId: string | null): { saves: { id: string; boardId: string }[]; change: StoreAgentChange } {
  return store.transaction(() => {
    if (readItemRow(store, item.id)) throw new Error(`item ${item.id} exists already`);
    store.putItem(item);
    const saves = boardId ? store.addSaves(boardId, [item.id]).map((s) => ({ id: s.id, boardId: s.boardId })) : [];
    const saveRows = saves.map((s) => readSaveRow(store, s.id)).filter((r) => r !== null);
    return { saves, change: typedChange("create_item", { items: [{ before: null, after: readItemRow(store, item.id)! }], saves: saveRows.map((after) => ({ before: null, after })) }) };
  });
}

/** store.putItem of an edit to an existing item, and the typed update_item of its row before and after. */
export function updateItemWithChange(store: Store, item: StashItem): { item: StashItem; change: StoreAgentChange } {
  return store.transaction(() => {
    const before = readItemRow(store, item.id);
    if (!before) throw new Error(`item ${item.id} is not in the store`);
    const put = store.putItem(item);
    return { item: put, change: typedChange("update_item", { items: [{ before, after: readItemRow(store, item.id)! }] }) };
  });
}
