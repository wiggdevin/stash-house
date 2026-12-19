import { getStore } from "@stash/data";
import type { StoreScope } from "@stash/schema";

export const isPlaceholderItem = (storeScope: StoreScope, id: string): boolean =>
  getStore(storeScope).getItem(id)?.provenance?.generation?.provider === "mock";

export const realItems = (storeScope: StoreScope, ids: Iterable<string>) =>
  [...ids].filter((id) => !isPlaceholderItem(storeScope, id));

export function realSourceSet(storeScope: StoreScope, ids: Iterable<string> = []): Set<string> {
  const set = new Set<string>();
  const add = set.add.bind(set);
  set.add = (id: string) => (isPlaceholderItem(storeScope, id) ? set : add(id));
  for (const id of ids) set.add(id);
  return set;
}

export const SITE_SOURCES_MAX = 200;

export function recentSourceSet(storeScope: StoreScope, ids: Iterable<string> = [], max = SITE_SOURCES_MAX): Set<string> {
  const set = realSourceSet(storeScope);
  const add = set.add.bind(set);
  set.add = (id: string) => {
    set.delete(id);
    add(id);
    while (set.size > max) set.delete(set.values().next().value as string);
    return set;
  };
  for (const id of ids) set.add(id);
  return set;
}
