"use client";
import { useCallback, useRef, useState } from "react";

export type DockView = "rest" | "focus" | "thread" | "working" | "done";
export interface DockState { view: DockView; pinned: boolean; restorePin?: boolean; busy: boolean; via: "pointer" | "key"; }
export type DockEvent = { type: "open"; via?: "pointer" | "key"; thread?: boolean } | { type: "expand" | "collapse" | "esc" | "send" | "stop" | "pin" | "unpin" | "openThread" | "doneTimeout" | "close" } | { type: "busy"; busy: boolean } | { type: "outside"; draftEmpty: boolean };
export const DOCK_INITIAL: DockState = { view: "rest", pinned: false, busy: false, via: "pointer" };
export const isOpen = (s: DockState) => s.pinned || s.view === "focus" || s.view === "thread";

export function dockReducer(s: DockState, e: DockEvent): DockState {
  const next = transition(s, e);
  // Collapsing releases page space until the next entry into the thread.
  return next.restorePin && next.view === "thread" ? { ...next, pinned: true, restorePin: false } : next;
}

function transition(s: DockState, e: DockEvent): DockState {
  switch (e.type) {
    case "open": return s.pinned ? s : { ...s, view: e.thread || s.busy || s.view === "working" || s.view === "thread" ? "thread" : "focus", via: e.via ?? "pointer" };
    case "expand": return s.pinned ? s : { ...s, view: "thread" };
    case "collapse": return s.view !== "thread" ? s : { ...s, pinned: false, restorePin: s.pinned, view: s.busy ? "working" : "focus" };
    case "esc": return s.pinned ? s : s.view === "thread" ? { ...s, view: s.busy ? "working" : "focus" } : s.view === "focus" ? { ...s, view: s.busy ? "working" : "rest" } : s;
    case "send": return { ...s, busy: true, view: s.pinned ? s.view : "thread" };
    case "busy": return e.busy === s.busy ? s : e.busy ? { ...s, busy: true, view: s.pinned || s.view === "working" ? s.view : s.view === "rest" || s.view === "done" ? "working" : "thread" } : { ...s, busy: false, view: s.view === "working" ? "done" : s.view };
    case "stop": return s;
    case "pin": return { ...s, pinned: true, view: "thread" };
    case "unpin": return s.pinned ? { ...s, pinned: false, view: "thread" } : s;
    case "outside": return s.pinned ? s : s.view === "thread" ? { ...s, view: s.busy ? "working" : "focus" } : s.view === "focus" ? (s.busy ? { ...s, view: "working" } : e.draftEmpty ? { ...s, view: "rest" } : s) : s;
    case "openThread": return s.pinned ? s : { ...s, view: "thread", via: "pointer" };
    case "doneTimeout": return s.view === "done" ? { ...s, view: "rest" } : s;
    case "close": return s.pinned ? s : { ...s, view: s.busy ? "working" : "rest" };
  }
}

export type FocusTarget = "composer" | "tools" | "expand" | "capsule" | "open" | "stop" | "view" | "blur" | null;
export const focusTarget = (prev: DockState, next: DockState, e: DockEvent, hasOpen = true): FocusTarget =>
  e.type === "esc" && prev.pinned ? "blur" : prev.view === next.view && prev.pinned === next.pinned ? null
  : next.view === "working" ? (hasOpen ? "open" : "stop") : next.view === "rest" ? "capsule" : next.view === "done" ? (prev.view === "working" ? "view" : null) : "composer";

const ALWAYS = () => true;
export function useDockState(hasOpen: () => boolean = ALWAYS, unified = false) {
  const [state, setState] = useState(DOCK_INITIAL), ref = useRef(state);
  const dispatch = useCallback((e: DockEvent): FocusTarget => {
    const prev = ref.current;
    let next = dockReducer(prev, e);
    // Only an explicit chat entry shows the agent. There is no headerless chat
    // state in the library, and collapsing always returns to search.
    if (unified && next.view === "focus") {
      next = dockReducer(next, { type: e.type === "open" ? "expand" : "close" });
    }
    if (next !== prev) { ref.current = next; setState(next); }
    return focusTarget(prev, next, e, hasOpen());
  }, [hasOpen, unified]);
  return [state, dispatch, ref] as const;
}
