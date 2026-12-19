import type { ItemSummary } from "@stash/schema";
import { DEFAULT_ASPECT } from "@/library/masonry";

export function splitColumns(items: readonly ItemSummary[], n: number): ItemSummary[][] {
  const cols: ItemSummary[][] = Array.from({ length: Math.max(1, n) }, () => []);
  const heights = cols.map(() => 0);
  for (const s of items) {
    let at = 0;
    for (let i = 1; i < cols.length; i++) if (heights[i]! < heights[at]!) at = i;
    cols[at]!.push(s);
    const w = s.cover?.width, h = s.cover?.height;
    heights[at]! += (w && h ? h / w : 1 / DEFAULT_ASPECT) + 0.05;
  }
  return cols;
}
