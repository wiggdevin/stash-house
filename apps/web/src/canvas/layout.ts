/**
 * Where the canvas chrome goes (pure; canvas audit 2026-12-07, #1). The inspector is the one right-hand dock: every
 * make panel lands in its slot. On a wide screen it sits left of the agent chat when the chat is open, and it stops
 * above the bottom chrome (toolbar and prompt bar) when the two would overlap; the sync status pill and the fit insets
 * move with it. Under 640px the inspector is a bottom sheet, and only one sheet is ever open.
 */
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
}

/**
 * @param chatWidth screen width the open chat dock takes from the right edge (0 when closed or full screen)
 * @param chrome the bottom chrome band, or null when it is not measured
 * @param docked true when the inspector is shown docked on the right
 */
export function dockLayout(size: Size, opts: { docked: boolean; panel: boolean; chatWidth: number; chrome: ChromeBand | null }): DockLayout {
  const width = opts.panel ? DOCK_WIDTH_PANEL : DOCK_WIDTH;
  const right = DOCK_GAP + opts.chatWidth;
  if (!opts.docked) return { right, bottom: DOCK_GAP, width, statusRight: right, fitRight: opts.chatWidth };
  const dockLeft = size.width - right - width;
  const c = opts.chrome;
  // The dock clears the bottom chrome only when they would overlap sideways; otherwise it runs full height.
  const overlaps = !!c && c.right > dockLeft - DOCK_GAP && c.left < size.width - right;
  const bottom = overlaps ? Math.max(DOCK_GAP, size.height - c.top + DOCK_GAP) : DOCK_GAP;
  return { right, bottom, width, statusRight: right + width + DOCK_GAP, fitRight: opts.chatWidth + width + DOCK_GAP };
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
 * (review 1z W15).
 */
export function dockInsets(base: Insets, size: Size, layout: DockLayout, narrow: boolean, withDock: boolean): Insets {
  if (narrow) return withDock ? { ...base, bottom: Math.round(size.height * 0.48) } : base;
  return layout.fitRight ? { ...base, right: base.right + layout.fitRight } : base;
}

/** The toolbar re-centres on pin and unpin on the dock's own pin spring (SIZE; dock.md §7); instant under reduced motion. */
export const toolbarTransition = (reduced: boolean): Transition => pinLayout(reduced);
