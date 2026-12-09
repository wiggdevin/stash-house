/**
 * Coverage flags of a storyboard (S1; the CoverageFlags panel). Pure over the live shots, so a flag clears as soon as
 * the board is fixed. A flag names the shot to look at (`frameId`), or none when the board as a whole lacks something.
 *
 * - Missing: no wide shot (nothing sets the scene) or no close shot (nothing to feel), from 3 shots up.
 * - Repeated: two shots in a row with the same type and camera (a jump cut), and two shots with the same caption.
 * - Empty: a shot with no caption (the sheet and the animatic show it blank).
 */
import { shotTypeLabel } from "./labels";
import type { Shot } from "./model";

export interface CoverageFlag {
  id: string;
  kind: "missing" | "repeated" | "empty";
  text: string;
  /** The shot this flag points at; null for a board-wide flag. */
  frameId: string | null;
}

const WIDE = new Set(["wide"]);
const CLOSE = new Set(["close", "insert"]);
const typeWord = (t: string) => (t === "pov" ? "POV" : shotTypeLabel(t).toLowerCase());

export function coverageFlags(shots: readonly Shot[]): CoverageFlag[] {
  const out: CoverageFlag[] = [];
  if (shots.length >= 3) {
    if (!shots.some((s) => WIDE.has(s.shotType))) out.push({ id: "missing-wide", kind: "missing", text: "No wide shot: nothing sets the scene.", frameId: null });
    if (!shots.some((s) => CLOSE.has(s.shotType))) out.push({ id: "missing-close", kind: "missing", text: "No close-up or insert: nothing up close.", frameId: null });
  }
  shots.forEach((s, i) => {
    const prev = shots[i - 1];
    if (prev && prev.shotType === s.shotType && prev.shotCamera === s.shotCamera)
      out.push({ id: `jump-${s.id}`, kind: "repeated", text: `Shots ${i} and ${i + 1} are both ${typeWord(s.shotType)}, same camera: a jump cut.`, frameId: s.id });
  });
  const seen = new Map<string, number>();
  shots.forEach((s, i) => {
    const key = s.caption.trim().toLowerCase();
    if (!key) return void out.push({ id: `empty-${s.id}`, kind: "empty", text: `Shot ${i + 1} has no caption.`, frameId: s.id });
    const first = seen.get(key);
    if (first === undefined) seen.set(key, i);
    else out.push({ id: `same-${s.id}`, kind: "repeated", text: `Shots ${first + 1} and ${i + 1} have the same caption.`, frameId: s.id });
  });
  return out;
}
