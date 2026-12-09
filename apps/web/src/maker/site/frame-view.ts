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

export function getFrameBuiltView(frameId: string): boolean {
  return built.has(frameId);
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

/**
 * Devices beside a frame (S2b, brief decisions 1 and 3): tablet and phone drawn right of the frame as view state, for
 * at most one frame at a time (turning them on for a frame turns them off for the one before). Default off.
 */
let devicesFrame: string | null = null;

export function setFrameDevices(frameId: string, on: boolean) {
  const next = on ? frameId : devicesFrame === frameId ? null : devicesFrame;
  if (next === devicesFrame) return;
  devicesFrame = next;
  listeners.forEach((l) => l());
}

export function getDevicesFrame(): string | null {
  return devicesFrame;
}

export function useDevicesFrame(): string | null {
  return useSyncExternalStore(subscribe, getDevicesFrame, () => null);
}

/** The page a site frame shows in all its widths (S2b, decision 13), by page path; absent: the home page. */
let pages: ReadonlyMap<string, string> = new Map();

export function setFramePage(frameId: string, path: string) {
  if ((pages.get(frameId) ?? "index") === path) return;
  const next = new Map(pages);
  if (path === "index") next.delete(frameId);
  else next.set(frameId, path);
  pages = next;
  listeners.forEach((l) => l());
}

export function getFramePage(frameId: string): string {
  return pages.get(frameId) ?? "index";
}

export function useFramePage(frameId: string): string {
  return useSyncExternalStore(subscribe, () => getFramePage(frameId), () => "index");
}

export function __resetFrameViews() {
  built = new Set();
  barWidths = new Map();
  devicesFrame = null;
  pages = new Map();
  listeners.forEach((l) => l());
}
