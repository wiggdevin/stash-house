import { getStore } from "@stash/data";
import type { StoreScope } from "@stash/schema";

export const isPlaceholderItem = (storeScope: StoreScope, id: string): boolean =>
  getStore(storeScope).getItem(id)?.provenance?.generation?.provider === "mock";

/** The item and, when it is a crop, what it was cropped from, nearest first. */
export function cropChain(storeScope: StoreScope, id: string): string[] {
  const chain = [id];
  for (let at = id; chain.length < 20; ) {
    const from = getStore(storeScope).getItem(at)?.provenance;
    const parent = from?.origin === "derived" ? from.derivedFrom?.itemId : undefined;
    if (!parent || chain.includes(parent)) break;
    chain.push(at = parent);
  }
  return chain;
}

export const realItems = (storeScope: StoreScope, ids: Iterable<string>) =>
  [...ids].filter((id) => !isPlaceholderItem(storeScope, id));

export function realSourceSet(storeScope: StoreScope, ids: Iterable<string> = []): Set<string> {
  const set = new Set<string>(), add = set.add.bind(set);
  set.add = (id: string) => (isPlaceholderItem(storeScope, id) ? set : add(id));
  for (const id of ids) set.add(id);
  return set;
}

export function recentSourceSet(storeScope: StoreScope, ids: Iterable<string> = [], max = 200): Set<string> {
  const set = realSourceSet(storeScope), add = set.add.bind(set);
  set.add = (id: string) => { set.delete(id); add(id); while (set.size > max) set.delete(set.values().next().value as string); return set; };
  for (const id of ids) set.add(id);
  return set;
}
