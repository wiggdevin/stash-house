/**
 * Mock generations are placeholders, not images (dock intent decision 2, brief 2026-12-08). The mock provider draws a
 * flat colour, so its results never become an agent reference: they stay out of the inspiration digest and out of the
 * set of items a run may send to an image provider.
 */
import { getStore } from "@stash/data";
import type { StoreScope } from "@stash/schema";

/** True for an item the mock image provider made. */
export function isPlaceholderItem(storeScope: StoreScope, id: string): boolean {
  return getStore(storeScope).getItem(id)?.provenance?.generation?.provider === "mock";
}

/** The ids that are not mock placeholders, in order. */
export const realItems = (storeScope: StoreScope, ids: Iterable<string>) => [...ids].filter((id) => !isPlaceholderItem(storeScope, id));

/**
 * A run's source set that never takes a placeholder: every writer (inspiration, the canvas refresh, and jobs.ts adding
 * the run's own results) goes through `add`, so a mock result can never be remixed or used as a reference.
 */
export function realSourceSet(storeScope: StoreScope, ids: Iterable<string> = []): Set<string> {
  const set = new Set<string>();
  const add = set.add.bind(set);
  set.add = (id: string) => (isPlaceholderItem(storeScope, id) ? set : add(id));
  for (const id of ids) set.add(id);
  return set;
}

/** Found library items kept per run (Neon review WARN 3): the last ones, so a long conversation cannot grow the set. */
export const SITE_SOURCES_MAX = 200;

/**
 * A placeholder-free set that keeps the last `max` unique ids: adding an id again moves it to the end, and the oldest
 * id leaves when the set is full.
 */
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
