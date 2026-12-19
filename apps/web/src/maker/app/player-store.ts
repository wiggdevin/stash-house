import { useSyncExternalStore } from "react";

export type PlayView = { canvasId: string; makeId: string; startFrameId: string };
let view: PlayView | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export const appPlayer = {
  open(next: PlayView) { view = next; emit(); },
  close() { if (view) { view = null; emit(); } },
  get: () => view,
  subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
};

export const usePlayView = () => useSyncExternalStore(appPlayer.subscribe, appPlayer.get, () => null);
