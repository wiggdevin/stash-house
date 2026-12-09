/**
 * Savee masonry (owner: A). Pure and deterministic, from docs/research/WEB-CAPTURE.md "Masonry grid":
 * - viewport buckets pick default/min/max columns; gridColumnsRatio maps 0..1 onto min..default..max
 * - gridSpacingRatio picks a spacing scale; spacingPerc = columnSpacing * scale * columns
 * - shortest-column-first placement in width-relative units (ratio + R/(1-R)), ties to the lowest column
 * - exact slots: every tile gets x/y/w/h up front, so nothing reflows when media loads (PRIOR-SAVEE rule 13)
 * Placement is greedy over the tile list, so appending tiles never moves the tiles already placed.
 */
import type { TileSize } from "@/contracts";

export interface MasonryTile {
  id: string;
  /** width / height */
  aspect: number;
}

export interface MasonrySettings {
  columnsRatio: number; // 0..1, default .5
  spacingRatio: number; // 0..1, default .75
}

export const DEFAULT_MASONRY: MasonrySettings = { columnsRatio: 0.5, spacingRatio: 0.75 };

/** Fallback aspect (4:5) when a cover or its size is unknown. */
export const DEFAULT_ASPECT = 4 / 5;

export interface MasonrySlot {
  id: string;
  column: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MasonryLayout {
  columns: number;
  gapPx: number;
  columnWidth: number;
  /** column index -> tile ids in order */
  slots: string[][];
  /** Exact slot per tile id (px, relative to the grid's content box). */
  rects: Map<string, MasonrySlot>;
  /** Tallest column, px (the grid's height). */
  height: number;
  /** Width the layout was computed for (content box, page margins excluded). */
  width: number;
}

export type LayoutMasonry = (tiles: MasonryTile[], viewport: { width: number; height: number }, settings?: MasonrySettings) => MasonryLayout;

interface Bucket {
  name: string;
  maxWidth: number;
  /** small-landscape only applies when the viewport is short. */
  maxHeight?: number;
  columns: number;
  min?: number;
  max?: number;
}

/** Viewport buckets (module 98461 / 28642 in Savee's _app). */
export const BUCKETS: readonly Bucket[] = [
  { name: "small", maxWidth: 599, columns: 3 },
  { name: "small-landscape", maxWidth: 799, maxHeight: 479, columns: 3 },
  { name: "medium-portrait", maxWidth: 979, columns: 3, min: 3, max: 7 },
  { name: "medium", maxWidth: 1024, columns: 4, min: 4, max: 14 },
  { name: "large", maxWidth: 1599, columns: 5, min: 4, max: 14 },
  { name: "x-large", maxWidth: 2199, columns: 6, min: 4, max: 14 },
  { name: "xx-large", maxWidth: Number.POSITIVE_INFINITY, columns: 8, min: 4, max: 14 },
];

/** Column-config table ZG: per-column-count spacing (ids 1..14). */
export function columnSpacing(columns: number): number {
  const table = [2, 3, 2.5, 2.1, 1.8, 1.6];
  return columns >= 7 ? 1 : (table[Math.max(1, columns) - 1] ?? 1);
}

/** gridSpacingRatio -> scale: id = 1 + floor(r * 8) over these scales. Default .75 -> 1.4. */
export const SPACING_SCALES = [0.2, 0.4, 0.6, 0.8, 1, 1.2, 1.4, 2, 2.5] as const;

export function spacingScale(ratio: number): number {
  const r = clamp01(ratio);
  return SPACING_SCALES[Math.min(SPACING_SCALES.length - 1, Math.floor(r * 8))]!;
}

/**
 * Grid side margin per breakpoint, as measured on board-1440.png (tiles 34..1407) and board-390.png
 * (tiles from 12). Savee's --page-margin (10/22/24/48) plus the half-gap inset its row keeps. Must match
 * GRID_GUTTER below, which the browse layout applies.
 */
export function pageMargin(viewportWidth: number): number {
  if (viewportWidth >= 1600) return 48;
  if (viewportWidth >= 1025) return 34;
  if (viewportWidth >= 600) return 22;
  return 12;
}

/** Tailwind classes for the same margins (browse layout, nav, related grid). */
export const GRID_GUTTER = "px-3 min-[600px]:px-page min-[1025px]:px-[34px] min-[1600px]:px-page";

export function bucketFor(viewport: { width: number; height: number }): Bucket {
  for (const b of BUCKETS) {
    if (viewport.width > b.maxWidth) continue;
    if (b.maxHeight !== undefined && viewport.height > b.maxHeight) continue;
    return b;
  }
  return BUCKETS[BUCKETS.length - 1]!;
}

/** Column count for a viewport and gridColumnsRatio. */
export function columnsFor(viewport: { width: number; height: number }, columnsRatio = DEFAULT_MASONRY.columnsRatio): number {
  const b = bucketFor(viewport);
  // Buckets without min/max return ZG[columns].id, one higher than the default (4 at 390, as observed).
  if (b.min === undefined || b.max === undefined) return b.columns + 1;
  const r = clamp01(columnsRatio);
  if (r <= 0.5) return Math.round(b.min + (b.columns - b.min) * (r / 0.5));
  return Math.round(b.columns + (b.max - b.columns) * ((r - 0.5) / 0.5));
}

export interface GridMetrics {
  columns: number;
  /** spacingPerc / 100 */
  spacingFraction: number;
  gapPx: number;
  columnWidth: number;
  /** Content width (viewport minus page margins, or the measured container). */
  width: number;
}

/**
 * spacingPerc = columnSpacing * scale * columns (% of the content width, shared by the columns), so
 * gap = width * R / columns and the column width takes the rest. 1440 -> 5 columns, ~35px gaps.
 */
export function gridMetrics(
  viewport: { width: number; height: number },
  settings: MasonrySettings = DEFAULT_MASONRY,
  containerWidth?: number,
): GridMetrics {
  const columns = columnsFor(viewport, settings.columnsRatio);
  const width = Math.max(0, containerWidth ?? viewport.width - 2 * pageMargin(viewport.width));
  const spacingFraction = (columnSpacing(columns) * spacingScale(settings.spacingRatio) * columns) / 100;
  const gapPx = (width * spacingFraction) / columns;
  const columnWidth = columns > 0 ? Math.max(0, (width - gapPx * (columns - 1)) / columns) : 0;
  return { columns, spacingFraction, gapPx, columnWidth, width };
}

/** Tile overlay size from column width (<230 small, <375 medium, else large). */
export function tileSize(columnWidth: number): TileSize {
  if (columnWidth < 230) return "small";
  if (columnWidth < 375) return "medium";
  return "large";
}

function safeAspect(aspect: number): number {
  return Number.isFinite(aspect) && aspect > 0 ? aspect : DEFAULT_ASPECT;
}

export const layoutMasonry = (
  tiles: MasonryTile[],
  viewport: { width: number; height: number },
  settings: MasonrySettings = DEFAULT_MASONRY,
  containerWidth?: number,
): MasonryLayout => {
  const m = gridMetrics(viewport, settings, containerWidth);
  const cols = Math.max(1, m.columns);
  const slots: string[][] = Array.from({ length: cols }, () => []);
  const rects = new Map<string, MasonrySlot>();
  // Width-relative accumulation (Savee): each tile adds 1/aspect + gap/columnWidth.
  const gapRatio = m.columnWidth > 0 ? m.gapPx / m.columnWidth : 0;
  const acc = new Array<number>(cols).fill(0);
  for (const t of tiles) {
    if (rects.has(t.id)) continue; // stable ids: a duplicate never takes a second slot
    let col = 0;
    for (let c = 1; c < cols; c++) if (acc[c]! < acc[col]! - 1e-9) col = c;
    const ratio = 1 / safeAspect(t.aspect);
    const y = acc[col]! * m.columnWidth;
    const height = ratio * m.columnWidth;
    rects.set(t.id, { id: t.id, column: col, x: col * (m.columnWidth + m.gapPx), y, width: m.columnWidth, height });
    slots[col]!.push(t.id);
    acc[col] = acc[col]! + ratio + gapRatio;
  }
  const tallest = Math.max(0, ...acc) * m.columnWidth - (tiles.length ? m.gapPx : 0);
  return { columns: cols, gapPx: m.gapPx, columnWidth: m.columnWidth, slots, rects, height: Math.max(0, tallest), width: m.width };
};

/** Tiles whose slot intersects [top, bottom] (virtualised columns). */
export function visibleIds(layout: MasonryLayout, top: number, bottom: number): string[] {
  const out: string[] = [];
  for (const col of layout.slots) {
    for (const id of col) {
      const r = layout.rects.get(id)!;
      if (r.y + r.height < top) continue;
      if (r.y > bottom) break; // columns are y-sorted
      out.push(id);
    }
  }
  return out;
}

function clamp01(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5;
}
