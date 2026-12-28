import type { StashItem } from "@stash/schema";
import { createStore } from "./create-store";
import { useStore } from "./shared";

/** What this page knows about pictures made but not saved: still a draft, saved since, or deleted. Only a draft changes state, so a late read cannot undo a save. */
export type DraftState = "draft" | "kept" | "gone";
const store = createStore<ReadonlyMap<string, DraftState>>(new Map());

export function markDrafts(itemIds: readonly string[], state: DraftState): void {
  const next = new Map(store.get());
  for (const id of itemIds) if ((next.get(id) ?? "draft") === "draft") next.set(id, state);
  store.set(next);
}
/** A picture that was filed some other way (on a board, a canvas, a favorite) is saved too. */
export const markKept = (itemIds: readonly string[]): void => markDrafts(itemIds.filter((id) => store.get().get(id) === "draft"), "kept");
/** Notes an item just read that is still a draft, for a card or page that did not make it. */
export const noteDraft = (item: StashItem): void => { if (item.provenance.generation?.draft) markDrafts([item.id], "draft"); };
export const draftState = (itemId: string): DraftState | undefined => store.get().get(itemId);
export const draftsHere = (): string[] => [...store.get()].flatMap(([id, state]) => (state === "draft" ? [id] : []));
export const useDrafts = () => useStore(store, new Map() as ReadonlyMap<string, DraftState>);
export const resetDrafts = () => store.set(new Map());
