/**
 * Where the canvas chrome goes (pure; canvas audit 2026-12-07, #1). The inspector is the one right-hand dock: every
 * make panel lands in its slot. On a wide screen it sits left of the agent chat when the chat is open, and it stops
 * above the bottom chrome (toolbar and prompt bar) when the two would overlap; the sync status pill and the fit insets
 * move with it. Under 640px the inspector is a bottom sheet, and only one sheet is ever open.
 */
import { TRAY_WIDTH } from "@stash/schema";
import type { Transition } from "motion/react";
import { pinLayout } from "@/agent-ui/dock/motion";
import type { Insets, Size } from "./viewport";

/** Gap between the dock and the screen edges, the chat and the bottom chrome (px). */
export const DOCK_GAP = 12;
/** Inspector width without a make panel, and with one (ad, brand kit, site, clip need the room). */
export const DOCK_WIDTH = 280;
export const DOCK_WIDTH_PANEL = 360;

/** Screen x range and top of the bottom chrome (toolbar and prompt bar), in host coordinates. */
export interface ChromeBand {
  left: number;
  right: number;
  top: number;
}

export interface DockLayout {
  /** The inspector's right and bottom offsets and width (wide screens). */
  right: number;
  bottom: number;
  width: number;
  /** Right offset of the status pill, clear of the dock and the chat. */
  statusRight: number;
  /** Extra right inset for fitting content clear of the dock and the chat. */
  fitRight: number;
  /** Extra left inset for fitting content clear of the open canvas sidebar (W2-4a). */
  fitLeft: number;
}

/**
 * @param chatWidth screen width the open chat dock takes from the right edge (0 when closed or full screen)
 * @param chrome the bottom chrome band, or null when it is not measured
 * @param docked true when the inspector is shown docked on the right
 * @param leftWidth screen width the open canvas sidebar takes from the left edge (0 when closed or a sheet)
 */
export function dockLayout(size: Size, opts: { docked: boolean; panel: boolean; chatWidth: number; chrome: ChromeBand | null; leftWidth?: number; railHeight?: number }): DockLayout {
  const width = opts.panel ? DOCK_WIDTH_PANEL : DOCK_WIDTH;
  const right = DOCK_GAP + opts.chatWidth;
  const fitLeft = opts.leftWidth ?? 0;
  const floor = DOCK_GAP + (opts.railHeight ?? 0);
  if (!opts.docked) return { right, bottom: floor, width, statusRight: right, fitRight: opts.chatWidth, fitLeft };
  const dockLeft = size.width - right - width;
  const c = opts.chrome;
  // The dock clears the bottom chrome only when they would overlap sideways; otherwise it runs full height.
  const overlaps = !!c && c.right > dockLeft - DOCK_GAP && c.left < size.width - right;
  const bottom = overlaps ? Math.max(floor, size.height - c.top + DOCK_GAP) : floor;
  return { right, bottom, width, statusRight: right + width + DOCK_GAP, fitRight: opts.chatWidth + width + DOCK_GAP, fitLeft };
}

/** The least docked Inspector height worth showing (review WARN 9); below it the Inspector yields to its Inspect chip. */
export const INSPECTOR_MIN_H = 320;
/** The Inspect chip's width (h-9, icon and "Inspect", measured 92px at 1440): the status pill sits left of it. */
export const INSPECT_CHIP_WIDTH = 96;

/**
 * Whether the docked Inspector gives the right slot up for its Inspect chip (wide screens only): while the agent dock is
 * pinned (one right slot, dock.md §3 S7; review BLOCK 3), or when less than INSPECTOR_MIN_H of height is left above the
 * bottom chrome (review WARN 9). `inspectWins` is the Inspect chip pressed: the Inspector stays until the dock opens or
 * pins again.
 */
export function inspectorYields(size: Size, docked: DockLayout, o: { narrow: boolean; pinned: boolean; inspectWins: boolean }): boolean {
  if (o.narrow || o.inspectWins) return false;
  return o.pinned || size.height - docked.bottom - DOCK_GAP < INSPECTOR_MIN_H;
}

/**
 * Fit insets with the dock and the chat kept clear: wide adds the pinned chat's width and, when shown, the dock's
 * (`layout.fitRight` holds both); narrow keeps the sheet's half clear. With no inspector a pinned chat still counts
 * (review 1z W15). The open canvas sidebar adds its width on the left (W2-4a); under 640px it is a sheet and adds nothing.
 */
export function dockInsets(base: Insets, size: Size, layout: DockLayout, narrow: boolean, withDock: boolean, railHeight = 0): Insets {
  if (narrow) return withDock ? { ...base, bottom: Math.max(Math.round(size.height * 0.48), Math.ceil(size.height * 0.46) + 16) + railHeight } : base;
  const right = layout.fitRight ? { right: base.right + layout.fitRight } : null;
  const left = layout.fitLeft ? { left: base.left + layout.fitLeft } : null;
  return right || left ? { ...base, ...right, ...left } : base;
}

/**
 * The least canvas band (px) the open sidebar leaves free beside the right column (pinned chat, docked Inspector):
 * W2-4a fix 1, B2. 220 because at 900px with the 400px pinned dock the 280px minimum sidebar still fits as a column,
 * and the toolbar keeps 188px of it (four 36px tools, then it scrolls in its capsule).
 */
export const MIN_FREE = 220;

/**
 * How the open canvas sidebar fits (W2-4a fix 2, R1 and R2): one width budget shared with the right column, two modes.
 * `column` when the room beside the right column (`right`, from logical state: the pinned dock, the docked Inspector)
 * keeps MIN_FREE free with the column at least `min` wide: it shows `width` clamped to that room and reserves what it
 * shows. Else (and always under 640px) `sheet`: it covers the canvas and reserves nothing. `max` is the widest the
 * resize handle may make it now; the stored (preferred) width stays apart from the shown width.
 */
export interface SidebarFit {
  mode: "closed" | "column" | "sheet";
  /** The width it shows at (0 closed; a sheet is full width). */
  width: number;
  /** The width it takes from the canvas on the left. */
  reserve: number;
  /** The widest the handle may resize it to now. */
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

/**
 * The expanded left rail holds the tools and the sidebar switches. 64px is the `w-rail` token;
 * under 640px it is 52px, one 44px target and 4px each side.
 */
export const RAIL_WIDTH = 64;
export const RAIL_WIDTH_NARROW = 52;
export const railWidth = (narrow: boolean): number => (narrow ? RAIL_WIDTH_NARROW : RAIL_WIDTH);

export const BOTTOM_RAIL_HEIGHT = 56;

/** The toolbar's centre x: the middle of the area the open sidebar (left) and the pinned chat (right) leave (W2-4a). */
export const toolbarCentre = (width: number, left: number, right: number): number => left + (width - left - right) / 2;

/** The toolbar re-centres on pin and unpin on the dock's own pin spring (SIZE; dock.md §7); instant under reduced motion. */
export const toolbarTransition = (reduced: boolean): Transition => pinLayout(reduced);
