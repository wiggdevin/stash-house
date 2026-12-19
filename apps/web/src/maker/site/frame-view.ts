"use client";
import { useSyncExternalStore } from "react";

let built: ReadonlySet<string> = new Set();
let barWidths: ReadonlyMap<string, number> = new Map();
let devicesFrame: string | null = null;
let pages: ReadonlyMap<string, string> = new Map();
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
const emit = () => listeners.forEach((l) => l());

export function setFrameBuiltView(frameId: string, on: boolean) {
  if (built.has(frameId) === on) return;
  const next = new Set(built);
  if (on) next.add(frameId); else next.delete(frameId);
  built = next; emit();
}
export const getFrameBuiltView = (frameId: string): boolean => built.has(frameId);
export const useFrameBuiltView = (frameId: string): boolean => useSyncExternalStore(subscribe, () => built.has(frameId), () => false);

export function setFrameBarWidth(frameId: string, width: number) {
  const w = Math.round(width);
  if ((barWidths.get(frameId) ?? 0) === w) return;
  const next = new Map(barWidths);
  if (w > 0) next.set(frameId, w); else next.delete(frameId);
  barWidths = next; emit();
}
export const useFrameBarWidth = (frameId: string): number => useSyncExternalStore(subscribe, () => barWidths.get(frameId) ?? 0, () => 0);

export function setFrameDevices(frameId: string, on: boolean) {
  const next = on ? frameId : devicesFrame === frameId ? null : devicesFrame;
  if (next === devicesFrame) return;
  devicesFrame = next; emit();
}
export const getDevicesFrame = (): string | null => devicesFrame;
export const useDevicesFrame = (): string | null => useSyncExternalStore(subscribe, getDevicesFrame, () => null);

export function setFramePage(frameId: string, path: string) {
  if ((pages.get(frameId) ?? "index") === path) return;
  const next = new Map(pages);
  if (path === "index") next.delete(frameId); else next.set(frameId, path);
  pages = next; emit();
}
export const getFramePage = (frameId: string): string => pages.get(frameId) ?? "index";
export const useFramePage = (frameId: string): string => useSyncExternalStore(subscribe, () => getFramePage(frameId), () => "index");

export function __resetFrameViews() {
  built = new Set(); barWidths = new Map(); devicesFrame = null; pages = new Map(); emit();
}
