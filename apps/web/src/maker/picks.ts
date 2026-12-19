import { PICKS_MAX, PickSchema, type Pick, type PickRole } from "@stash/schema";
import { useSyncExternalStore } from "react";

const EMPTY: readonly Pick[] = [];
const byCanvas = new Map<string, readonly Pick[]>();
const subs = new Set<() => void>();
const same = (a: Pick, b: Pick) => a.itemId === b.itemId && (a.part ?? null) === (b.part ?? null);
const put = (canvasId: string, next: readonly Pick[]) => { byCanvas.set(canvasId, next); subs.forEach((s) => s()); };

export const getPicks = (canvasId: string): readonly Pick[] => byCanvas.get(canvasId) ?? EMPTY;

export function addPick(canvasId: string, pick: Pick): void {
  const p = PickSchema.parse(pick);
  put(canvasId, [...getPicks(canvasId).filter((x) => !same(x, p)), p].slice(-PICKS_MAX));
}

export const removePick = (canvasId: string, pick: Pick): void => put(canvasId, getPicks(canvasId).filter((x) => !same(x, pick)));
export const setPickRole = (canvasId: string, pick: Pick, role: PickRole): void => put(canvasId, getPicks(canvasId).map((x) => (same(x, pick) ? { ...x, role } : x)));
export const clearPicks = (canvasId: string): void => put(canvasId, EMPTY);

export function usePicks(canvasId: string): readonly Pick[] {
  return useSyncExternalStore((fn) => (subs.add(fn), () => void subs.delete(fn)), () => getPicks(canvasId), () => EMPTY);
}
