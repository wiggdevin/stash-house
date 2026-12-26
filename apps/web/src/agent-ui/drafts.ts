import { createStore, useStore } from "./shared";

/** What this page knows about pictures made but not saved: still a draft, saved since, or discarded. */
export type DraftState = "draft" | "kept" | "gone";
const store = createStore<ReadonlyMap<string, DraftState>>(new Map());

export function markDrafts(itemIds: readonly string[], state: DraftState): void {
  const next = new Map(store.get());
  for (const id of itemIds) next.set(id, state);
  store.set(next);
}
/** A picture that was filed some other way (on a board, a canvas, a favorite) is saved too. */
export const markKept = (itemIds: readonly string[]): void => markDrafts(itemIds.filter((id) => store.get().get(id) === "draft"), "kept");
export const isDraft = (itemId: string): boolean => store.get().get(itemId) === "draft";
export const useDrafts = () => useStore(store, new Map() as ReadonlyMap<string, DraftState>);
export const resetDrafts = () => store.set(new Map());
