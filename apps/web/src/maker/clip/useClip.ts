"use client";
/**
 * The panel's ClipController (one per make id: the panel is keyed on it). Loads on mount; on unmount it saves a pending
 * edit and stops its timers. Mount, unmount and mount again (React strict mode) leaves one working controller.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { clipApi, type ClipApi } from "./client";
import { ClipController, type ClipView } from "./controller";

export function useClip(makeId: string, api: ClipApi = clipApi): { c: ClipController; view: ClipView } {
  const [c] = useState(() => new ClipController(makeId, api));
  const mounts = useRef(0);
  useEffect(() => {
    mounts.current++;
    void c.load();
    return () => {
      mounts.current--;
      // A strict-mode remount loads again before this settles; only the last unmount stops the controller.
      void c.flush().finally(() => {
        if (mounts.current === 0) c.stop();
      });
    };
  }, [c]);
  const view = useSyncExternalStore(c.subscribe, c.get, c.get);
  return { c, view };
}
