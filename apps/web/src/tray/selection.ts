/** Tray v2 multi-select: pure helpers, so the order and the cap are tested without a DOM. */
import type { ItemSummary } from "@stash/schema";

/** Mirrors CanvasHost's TRAY_DRAG_MAX (a test keeps them equal; importing it here would make a cycle). */
export const TRAY_SELECT_MAX = 24;

export function toggleSelected(sel: readonly string[], id: string): string[] {
  if (sel.includes(id)) return sel.filter((x) => x !== id);
  return sel.length >= TRAY_SELECT_MAX ? [...sel] : [...sel, id];
}

/** Shift-click: adds every tile between the last selected one and this one, in list order, up to the cap. */
export function rangeSelected(sel: readonly string[], id: string, order: readonly string[]): string[] {
  const anchor = sel.at(-1);
  const a = anchor === undefined ? -1 : order.indexOf(anchor);
  const b = order.indexOf(id);
  if (a < 0 || b < 0) return toggleSelected(sel, id);
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const out = [...sel];
  for (const x of order.slice(lo, hi + 1)) if (!out.includes(x) && out.length < TRAY_SELECT_MAX) out.push(x);
  return out;
}

/**
 * What a drag from `tile` carries: the whole selection (in selection order, the pressed tile first) when the tile is
 * selected, else just the tile. Items no longer loaded drop out.
 */
export function dragItems(sel: readonly string[], tile: ItemSummary, loaded: ReadonlyMap<string, ItemSummary>): ItemSummary[] {
  if (!sel.includes(tile.id)) return [tile];
  const rest = sel.filter((id) => id !== tile.id).map((id) => loaded.get(id));
  return [tile, ...rest.filter((s): s is ItemSummary => s !== undefined)].slice(0, TRAY_SELECT_MAX);
}
