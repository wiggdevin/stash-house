/**
 * Tray picks (integrator seam). Tray v2 (Maker-B) adds, removes and sets the role of picks; the canvas agent layer
 * reads them at send time into `context.picks`. One module store per tab, keyed by canvas id. A pick's role is
 * Background or Component (PickSchema); at most PICKS_MAX.
 */
import { PICKS_MAX, PickSchema, type Pick, type PickRole } from "@stash/schema";
import { useSyncExternalStore } from "react";

const EMPTY: readonly Pick[] = [];
const byCanvas = new Map<string, readonly Pick[]>();
const subs = new Set<() => void>();
const emit = () => subs.forEach((s) => s());

export function getPicks(canvasId: string): readonly Pick[] {
  return byCanvas.get(canvasId) ?? EMPTY;
}

const same = (a: Pick, b: Pick) => a.itemId === b.itemId && (a.part ?? null) === (b.part ?? null);

function put(canvasId: string, next: readonly Pick[]): void {
  byCanvas.set(canvasId, next);
  emit();
}

/** Adds (or re-roles) a pick; refuses invalid input; keeps the newest PICKS_MAX. */
export function addPick(canvasId: string, pick: Pick): void {
  const p = PickSchema.parse(pick);
  const rest = getPicks(canvasId).filter((x) => !same(x, p));
  put(canvasId, [...rest, p].slice(-PICKS_MAX));
}

export function removePick(canvasId: string, pick: Pick): void {
  put(canvasId, getPicks(canvasId).filter((x) => !same(x, pick)));
}

export function setPickRole(canvasId: string, pick: Pick, role: PickRole): void {
  put(canvasId, getPicks(canvasId).map((x) => (same(x, pick) ? { ...x, role } : x)));
}

export function clearPicks(canvasId: string): void {
  put(canvasId, EMPTY);
}

export function usePicks(canvasId: string): readonly Pick[] {
  return useSyncExternalStore(
    (fn) => {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
    () => getPicks(canvasId),
    () => EMPTY,
  );
}
