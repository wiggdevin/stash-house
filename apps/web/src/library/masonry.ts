import type { TileSize } from "@/contracts";

export interface MasonryTile { id: string; aspect: number; }
export interface MasonrySettings { columnsRatio: number; spacingRatio: number; }
type GridSettings = MasonrySettings | { columns: number; gapPx: number };
export const DEFAULT_MASONRY: MasonrySettings = { columnsRatio: 0.5, spacingRatio: 0.75 };
export const DEFAULT_ASPECT = 4 / 5;
export const GRID_GUTTER = "px-4 min-[600px]:px-page min-[1025px]:px-[34px] min-[1600px]:px-page";

type MasonrySlot = { id: string; column: number; x: number; y: number; width: number; height: number };
export interface MasonryLayout { columns: number; gapPx: number; columnWidth: number; slots: string[][]; rects: Map<string, MasonrySlot>; height: number; width: number; }

const BUCKETS = [
  { maxWidth: 599, columns: 3 },
  { maxWidth: 799, maxHeight: 479, columns: 3 },
  { maxWidth: 979, columns: 3, min: 3, max: 7 },
  { maxWidth: 1024, columns: 4, min: 4, max: 14 },
  { maxWidth: 1599, columns: 5, min: 4, max: 14 },
  { maxWidth: 2199, columns: 6, min: 4, max: 14 },
  { maxWidth: Infinity, columns: 8, min: 4, max: 14 },
] as const;
const COL_SPACING = [2, 3, 2.5, 2.1, 1.8, 1.6];
const SPACING_SCALES = [0.2, 0.4, 0.6, 0.8, 1, 1.2, 1.4, 2, 2.5] as const;
const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5);

export const spacingScale = (ratio: number) => SPACING_SCALES[Math.min(SPACING_SCALES.length - 1, Math.floor(clamp01(ratio) * 8))]!;
export const pageMargin = (w: number) => (w >= 1600 ? 48 : w >= 1025 ? 34 : w >= 600 ? 22 : 16);
export const tileSize = (columnWidth: number): TileSize => (columnWidth < 230 ? "small" : columnWidth < 375 ? "medium" : "large");

export function columnsFor(viewport: { width: number; height: number }, columnsRatio = DEFAULT_MASONRY.columnsRatio): number {
  const b = BUCKETS.find((x) => viewport.width <= x.maxWidth && (!("maxHeight" in x) || viewport.height <= x.maxHeight)) ?? BUCKETS.at(-1)!;
  if (!("min" in b)) return b.columns + 1;
  const r = clamp01(columnsRatio);
  return Math.round(r <= 0.5 ? b.min + (b.columns - b.min) * (r / 0.5) : b.columns + (b.max - b.columns) * ((r - 0.5) / 0.5));
}

export function gridMetrics(viewport: { width: number; height: number }, settings: GridSettings = DEFAULT_MASONRY, containerWidth?: number) {
  const width = Math.max(0, containerWidth ?? viewport.width - 2 * pageMargin(viewport.width));
  if ("columns" in settings) {
    const { columns, gapPx } = settings;
    const columnWidth = Math.max(0, width - gapPx * (columns - 1)) / columns;
    return { columns, spacingFraction: width ? gapPx * columns / width : 0, gapPx, columnWidth, width };
  }
  const columns = columnsFor(viewport, settings.columnsRatio);
  const colSpacing = columns >= 7 ? 1 : (COL_SPACING[Math.max(1, columns) - 1] ?? 1);
  const spacingFraction = (colSpacing * spacingScale(settings.spacingRatio) * columns) / 100;
  const gapPx = (width * spacingFraction) / columns;
  const columnWidth = columns > 0 ? Math.max(0, (width - gapPx * (columns - 1)) / columns) : 0;
  return { columns, spacingFraction, gapPx, columnWidth, width };
}

export function layoutMasonry(tiles: MasonryTile[], viewport: { width: number; height: number }, settings: GridSettings = DEFAULT_MASONRY, containerWidth?: number): MasonryLayout {
  const m = gridMetrics(viewport, settings, containerWidth);
  const cols = Math.max(1, m.columns);
  const slots: string[][] = Array.from({ length: cols }, () => []);
  const rects = new Map<string, MasonrySlot>();
  const gapRatio = m.columnWidth > 0 ? m.gapPx / m.columnWidth : 0;
  const acc = new Array<number>(cols).fill(0);
  for (const t of tiles) {
    if (rects.has(t.id)) continue;
    let col = 0;
    for (let c = 1; c < cols; c++) if (acc[c]! < acc[col]! - 1e-9) col = c;
    const ratio = 1 / (Number.isFinite(t.aspect) && t.aspect > 0 ? t.aspect : DEFAULT_ASPECT);
    rects.set(t.id, { id: t.id, column: col, x: col * (m.columnWidth + m.gapPx), y: acc[col]! * m.columnWidth, width: m.columnWidth, height: ratio * m.columnWidth });
    slots[col]!.push(t.id);
    acc[col] = acc[col]! + ratio + gapRatio;
  }
  const height = Math.max(0, Math.max(0, ...acc) * m.columnWidth - (tiles.length ? m.gapPx : 0));
  return { columns: cols, gapPx: m.gapPx, columnWidth: m.columnWidth, slots, rects, height, width: m.width };
}

export function visibleIds(layout: MasonryLayout, top: number, bottom: number): string[] {
  const out: string[] = [];
  for (const col of layout.slots) {
    for (const id of col) {
      const r = layout.rects.get(id)!;
      if (r.y + r.height < top) continue;
      if (r.y > bottom) break;
      out.push(id);
    }
  }
  return out;
}
