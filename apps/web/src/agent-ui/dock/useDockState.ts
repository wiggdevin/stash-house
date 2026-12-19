"use client";
import { useCallback, useRef, useState } from "react";

export type DockView = "rest" | "focus" | "thread" | "working" | "done";
export interface DockState { view: DockView; pinned: boolean; busy: boolean; via: "pointer" | "key"; }
export type DockEvent =
  | { type: "open"; via?: "pointer" | "key"; thread?: boolean }
  | { type: "expand" | "collapse" | "esc" | "send" | "stop" | "pin" | "unpin" | "openThread" | "doneTimeout" | "close" }
  | { type: "busy"; busy: boolean }
  | { type: "outside"; draftEmpty: boolean };

export const DOCK_INITIAL: DockState = { view: "rest", pinned: false, busy: false, via: "pointer" };
export const isOpen = (s: DockState) => s.pinned || s.view === "focus" || s.view === "thread";

export function dockReducer(s: DockState, e: DockEvent): DockState {
  switch (e.type) {
    case "open": return s.pinned ? s : { ...s, view: e.thread || s.busy || s.view === "working" || s.view === "thread" ? "thread" : "focus", via: e.via ?? "pointer" };
    case "expand": return s.pinned ? s : { ...s, view: "thread" };
    case "collapse": return s.pinned || s.view !== "thread" ? s : { ...s, view: s.busy ? "working" : "focus" };
    case "esc":
      if (s.pinned) return s;
      return s.view === "thread" ? { ...s, view: s.busy ? "working" : "focus" } : s.view === "focus" ? { ...s, view: s.busy ? "working" : "rest" } : s;
    case "send": return { ...s, busy: true, view: s.pinned ? s.view : "thread" };
    case "busy":
      if (e.busy === s.busy) return s;
      return e.busy
        ? { ...s, busy: true, view: s.pinned || s.view === "working" ? s.view : s.view === "rest" || s.view === "done" ? "working" : "thread" }
        : { ...s, busy: false, view: s.view === "working" ? "done" : s.view };
    case "stop": return s;
    case "pin": return { ...s, pinned: true, view: "thread" };
    case "unpin": return s.pinned ? { ...s, pinned: false, view: "thread" } : s;
    case "outside":
      if (s.pinned) return s;
      if (s.view === "thread") return { ...s, view: s.busy ? "working" : "focus" };
      return s.view === "focus" ? (s.busy ? { ...s, view: "working" } : e.draftEmpty ? { ...s, view: "rest" } : s) : s;
    case "openThread": return s.pinned ? s : { ...s, view: "thread", via: "pointer" };
    case "doneTimeout": return s.view === "done" ? { ...s, view: "rest" } : s;
    case "close": return s.pinned ? s : { ...s, view: s.busy ? "working" : "rest" };
  }
}

export type FocusTarget = "composer" | "expand" | "capsule" | "open" | "stop" | "view" | "blur" | null;

export function focusTarget(prev: DockState, next: DockState, e: DockEvent, hasOpen = true): FocusTarget {
  if (e.type === "esc" && prev.pinned) return "blur";
  if (prev.view === next.view && prev.pinned === next.pinned) return null;
  if (next.view === "working") return hasOpen ? "open" : "stop";
  if (next.view === "rest") return "capsule";
  if (next.view === "done") return prev.view === "working" ? "view" : null;
  return "composer";
}

const ALWAYS = () => true;
export function useDockState(hasOpen: () => boolean = ALWAYS) {
  const [state, setState] = useState(DOCK_INITIAL);
  const ref = useRef(state);
  const dispatch = useCallback((e: DockEvent): FocusTarget => {
    const prev = ref.current, next = dockReducer(prev, e);
    if (next !== prev) { ref.current = next; setState(next); }
    return focusTarget(prev, next, e, hasOpen());
  }, [hasOpen]);
  return [state, dispatch, ref] as const;
}
