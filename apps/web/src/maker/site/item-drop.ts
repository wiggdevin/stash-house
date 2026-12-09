/**
 * Tray drops onto maker panels (Maker-D). The tray drag is pointer based (CanvasHost.startTrayDrag), so a panel cannot
 * see a native drop: CanvasHost.dropAt hands the dragged summaries to the nearest `[data-item-drop]` element under the
 * pointer as an ITEM_DROP_EVENT instead of placing them on the canvas. Native drags (STASH_ITEM_MIME) still work too.
 */
import { ItemSummarySchema, type ItemSummary } from "@stash/schema";

export const ITEM_DROP_EVENT = "stash:item-drop";
export const ITEM_DROP_ATTR = "data-item-drop";

/** Give the summaries to the drop target under (x, y); true when one took them. */
export function dropOnTarget(under: Element | null, list: readonly ItemSummary[]): boolean {
  const target = under?.closest(`[${ITEM_DROP_ATTR}]`);
  if (!target) return false;
  target.dispatchEvent(new CustomEvent<readonly ItemSummary[]>(ITEM_DROP_EVENT, { detail: list }));
  return true;
}

/** The summaries a drop event carries, validated (anything else is ignored). */
export function droppedItems(e: Event): ItemSummary[] {
  const detail = (e as CustomEvent<unknown>).detail;
  if (!Array.isArray(detail)) return [];
  return detail.flatMap((d) => {
    const s = ItemSummarySchema.safeParse(d);
    return s.success ? [s.data] : [];
  });
}
