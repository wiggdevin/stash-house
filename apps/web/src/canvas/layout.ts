import { TRAY_WIDTH } from "@stash/schema";
import type { Insets, Size } from "./viewport";

export const DOCK_GAP = 12;
export const DOCK_WIDTH = 280;
export const DOCK_WIDTH_PANEL = 360;
export const INSPECTOR_MIN_H = 320;
export const INSPECT_CHIP_WIDTH = 96;
export const MIN_FREE = 220;
export const RAIL_WIDTH = 64;
export const RAIL_WIDTH_NARROW = 52;
export const BOTTOM_RAIL_HEIGHT = 56;

export interface ChromeBand {
  left: number;
  right: number;
  top: number;
}

interface DockLayout {
  right: number;
  bottom: number;
  width: number;
  statusRight: number;
  fitRight: number;
  fitLeft: number;
}

export function dockLayout(
  size: Size,
  opts: { docked: boolean; panel: boolean; chatWidth: number; chrome: ChromeBand | null; leftWidth?: number; railHeight?: number },
): DockLayout {
  const width = opts.panel ? DOCK_WIDTH_PANEL : DOCK_WIDTH;
  const right = DOCK_GAP + opts.chatWidth;
  const fitLeft = opts.leftWidth ?? 0;
  const floor = DOCK_GAP + (opts.railHeight ?? 0);
  if (!opts.docked) return { right, bottom: floor, width, statusRight: right, fitRight: opts.chatWidth, fitLeft };
  const dockLeft = size.width - right - width;
  const c = opts.chrome;
  const overlaps = !!c && c.right > dockLeft - DOCK_GAP && c.left < size.width - right;
  const bottom = overlaps ? Math.max(floor, size.height - c.top + DOCK_GAP) : floor;
  return { right, bottom, width, statusRight: right + width + DOCK_GAP, fitRight: opts.chatWidth + width + DOCK_GAP, fitLeft };
}

export function inspectorYields(size: Size, docked: DockLayout, o: { narrow: boolean; pinned: boolean; inspectWins: boolean }): boolean {
  return !o.narrow && !o.inspectWins && (o.pinned || size.height - docked.bottom - DOCK_GAP < INSPECTOR_MIN_H);
}

export function dockInsets(base: Insets, size: Size, layout: DockLayout, narrow: boolean, withDock: boolean, railHeight = 0): Insets {
  if (narrow) return withDock ? { ...base, bottom: Math.max(Math.round(size.height * 0.48), Math.ceil(size.height * 0.46) + 16) + railHeight } : base;
  const right = layout.fitRight ? { right: base.right + layout.fitRight } : null;
  const left = layout.fitLeft ? { left: base.left + layout.fitLeft } : null;
  return right || left ? { ...base, ...right, ...left } : base;
}

export interface SidebarFit {
  mode: "closed" | "column" | "sheet";
  width: number;
  reserve: number;
  max: number;
}

export function sidebarFit(o: { viewport: number; right: number; width: number; open: boolean; narrow: boolean; min: number }): SidebarFit {
  if (!o.open) return { mode: "closed", width: 0, reserve: 0, max: TRAY_WIDTH.max };
  const room = o.viewport - o.right - MIN_FREE;
  if (o.narrow || room < o.min) return { mode: "sheet", width: o.viewport, reserve: 0, max: TRAY_WIDTH.max };
  const max = Math.min(TRAY_WIDTH.max, room);
  const w = Math.max(o.min, Math.min(o.width, max));
  return { mode: "column", width: w, reserve: w, max };
}

export const railWidth = (narrow: boolean): number => (narrow ? RAIL_WIDTH_NARROW : RAIL_WIDTH);
export const toolbarCentre = (width: number, left: number, right: number): number => left + (width - left - right) / 2;
