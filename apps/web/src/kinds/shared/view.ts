/**
 * Canvas sheet helpers (owner: B): view-key writes and level of detail.
 *
 * View value shapes written by B (for C and DESIGN.md):
 *   viewCrop        "free" | "1:1" | "4:5" | "16:9"
 *   viewTrimIn/Out  seconds (number)
 *   viewLoop/Muted  boolean
 *   viewPosterTime  seconds (number)
 *   viewTitle/Note  string
 *   viewSampleText  string; viewFontSize px (number); viewFontWeight number; viewFontStyle "normal" | "italic"
 *   viewAxes        Record<axisTag, number>, written whole
 *   viewStep        step number n (1-based)
 *   viewPage        page index (0-based)
 *   viewScroll      0..1 fraction of the page height
 */
import { CANVAS_SPEC, type CanvasItemNode, type ItemKind } from "@stash/schema";
import type { SheetProps } from "@/contracts";

/** Sheet level of detail from the zoom-adjusted width. */
export type SheetDetail = "tiny" | "compact" | "full";
export const SHEET_TINY_BELOW = 160;
export const SHEET_COMPACT_BELOW = 360;

export function sheetDetail(screenWidth: number): SheetDetail {
  if (screenWidth < SHEET_TINY_BELOW) return "tiny";
  if (screenWidth < SHEET_COMPACT_BELOW) return "compact";
  return "full";
}

/**
 * A writer that only passes keys allowed by CANVAS_SPEC[kind].viewKeys. Other keys are dropped
 * (and reported in development), so a sheet can never write outside its contract.
 */
export function viewWriter(kind: ItemKind, onViewChange: SheetProps["onViewChange"]) {
  const allowed = new Set(CANVAS_SPEC[kind].viewKeys);
  /** False when the key is not allowed or the canvas refused the write. */
  return (key: `view${string}`, value: unknown): boolean | void => {
    if (!allowed.has(key)) {
      if (process.env.NODE_ENV !== "production") console.warn(`[kinds] ${kind}: view key ${key} is not allowed`);
      return false;
    }
    return onViewChange({ [key]: value } as Record<`view${string}`, unknown>);
  };
}

export function viewNumber(node: CanvasItemNode, key: `view${string}`, fallback: number): number {
  const v = (node as Record<string, unknown>)[key];
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export function viewBool(node: CanvasItemNode, key: `view${string}`, fallback: boolean): boolean {
  const v = (node as Record<string, unknown>)[key];
  return typeof v === "boolean" ? v : fallback;
}

export function viewString(node: CanvasItemNode, key: `view${string}`, fallback: string): string {
  const v = (node as Record<string, unknown>)[key];
  return typeof v === "string" ? v : fallback;
}

export function viewRecord(node: CanvasItemNode, key: `view${string}`): Record<string, number> {
  const v = (node as Record<string, unknown>)[key];
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v)) if (typeof n === "number" && Number.isFinite(n)) out[k] = n;
  return out;
}
