/**
 * Which flow is playing (A1). One per page: the panel's Play flow button and the canvas Play chip open it, the
 * canvas overlay draws the player (it holds the live frames), so the state lives here, outside both.
 * Back, Restart and the miss flash are player state only; nothing here writes to the doc.
 */
import { useSyncExternalStore } from "react";

export type PlayView = { canvasId: string; makeId: string; startFrameId: string };

let view: PlayView | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export const appPlayer = {
  open(next: PlayView) {
    view = next;
    emit();
  },
  close() {
    if (!view) return;
    view = null;
    emit();
  },
  get: () => view,
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
};

export const usePlayView = () => useSyncExternalStore(appPlayer.subscribe, appPlayer.get, () => null);
