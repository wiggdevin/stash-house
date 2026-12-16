import type { ItemSummary } from "@stash/schema";

/** Selection is unlimited. This is the drop limit and the size of one Add all undo step. */
export const TRAY_DRAG_MAX = 24;

export function toggleSelected(sel: readonly string[], id: string): string[] {
  return sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id];
}

/** Shift-click adds the range from the last selected tile, in list order. */
export function rangeSelected(sel: readonly string[], id: string, order: readonly string[]): string[] {
  const anchor = sel.at(-1);
  const a = anchor === undefined ? -1 : order.indexOf(anchor);
  const b = order.indexOf(id);
  if (a < 0 || b < 0) return toggleSelected(sel, id);
  const [lo, hi] = a < b ? [a, b] : [b, a];
  return [...new Set([...sel, ...order.slice(lo, hi + 1)])];
}

/** An empty payload refuses the drag. Never drop a subset on the user's behalf. */
export function dragItems(sel: readonly string[], tile: ItemSummary, known: ReadonlyMap<string, ItemSummary>): ItemSummary[] {
  if (!sel.includes(tile.id)) return [tile];
  if (sel.length > TRAY_DRAG_MAX) return [];
  const result = [tile];
  for (const id of sel) {
    if (id === tile.id) continue;
    const s = known.get(id);
    if (!s) return [];
    result.push(s);
  }
  return result;
}
