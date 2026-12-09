/**
 * Tray masonry: greedy shortest-column placement by cover aspect (the Savee grid's rule), so appending a page never
 * moves tiles already placed. Heights are in column-width units; unknown sizes use the 4:5 fallback.
 */
import type { ItemSummary } from "@stash/schema";
import { DEFAULT_ASPECT } from "@/library/masonry";

const heightOf = (s: ItemSummary): number => {
  const w = s.cover?.width;
  const h = s.cover?.height;
  return w && h ? h / w : 1 / DEFAULT_ASPECT;
};

export function splitColumns(items: readonly ItemSummary[], n: number): ItemSummary[][] {
  const cols: ItemSummary[][] = Array.from({ length: Math.max(1, n) }, () => []);
  const heights = cols.map(() => 0);
  for (const s of items) {
    let at = 0;
    for (let i = 1; i < cols.length; i++) if (heights[i]! < heights[at]!) at = i;
    cols[at]!.push(s);
    heights[at]! += heightOf(s) + 0.05;
  }
  return cols;
}
