"use client";
/**
 * Source or Built for a site frame that has layers (S2a). Local view state of this page, never stored in the doc:
 * Built draws the frame's latest build over its layers; the layers stay in the document, untouched.
 */
import { useSyncExternalStore } from "react";

let built: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

export function setFrameBuiltView(frameId: string, on: boolean) {
  if (built.has(frameId) === on) return;
  const next = new Set(built);
  if (on) next.add(frameId);
  else next.delete(frameId);
  built = next;
  listeners.forEach((l) => l());
}

export function useFrameBuiltView(frameId: string): boolean {
  const read = () => built.has(frameId);
  return useSyncExternalStore(subscribe, read, () => false);
}

/**
 * The on-screen width (px) of the site bar drawn on a frame's label row, so the label truncates before it instead of
 * running under it. 0 when no bar is shown.
 */
let barWidths: ReadonlyMap<string, number> = new Map();

export function setFrameBarWidth(frameId: string, width: number) {
  const w = Math.round(width);
  if ((barWidths.get(frameId) ?? 0) === w) return;
  const next = new Map(barWidths);
  if (w > 0) next.set(frameId, w);
  else next.delete(frameId);
  barWidths = next;
  listeners.forEach((l) => l());
}

export function useFrameBarWidth(frameId: string): number {
  const read = () => barWidths.get(frameId) ?? 0;
  return useSyncExternalStore(subscribe, read, () => 0);
}
