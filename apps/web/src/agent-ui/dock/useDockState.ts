"use client";
/**
 * Dock state machine (owner: Agent-B; docs/research/design-companion/dock.md §3, §6, §12 item 9). Pure reducer plus the
 * focus target of each transition, so the Esc ladder and focus rules are tested without a DOM.
 *
 * Views: rest (S0 capsule), focus (S1/S2 pill + tray), thread (S3/S4/S5 expanded panel), working (S6 capsule while a
 * run goes on), done (S6 done: check + "N placed · View" for 6s). `pinned` (S7) is a layout flag, not a view: a pinned
 * dock always shows the column, Esc only blurs, and only Unpin leaves it. `busy` mirrors the chat session.
 */
import { useCallback, useRef, useState } from "react";

export type DockView = "rest" | "focus" | "thread" | "working" | "done";

export interface DockState {
  view: DockView;
  pinned: boolean;
  busy: boolean;
  /** How the last open happened: a keyboard open swaps instantly (frequency rule, §6). */
  via: "pointer" | "key";
}

export type DockEvent =
  | { type: "open"; via?: "pointer" | "key"; /** The session has a thread to show (W1-C): open on it. */ thread?: boolean }
  | { type: "expand" }
  | { type: "collapse" }
  | { type: "esc" }
  | { type: "send" }
  | { type: "busy"; busy: boolean }
  | { type: "stop" }
  | { type: "pin" }
  | { type: "unpin" }
  | { type: "outside"; draftEmpty: boolean }
  | { type: "openThread" }
  | { type: "doneTimeout" }
  | { type: "close" };

export const DOCK_INITIAL: DockState = { view: "rest", pinned: false, busy: false, via: "pointer" };

/** True while the dock shows its open surface (the `agent-dock` landmark). */
export const isOpen = (s: DockState) => s.pinned || s.view === "focus" || s.view === "thread";

export function dockReducer(s: DockState, e: DockEvent): DockState {
  switch (e.type) {
    case "open":
      if (s.pinned) return s;
      // Opening while a run goes on, or with a thread to show, lands on the thread.
      return { ...s, view: e.thread || s.busy || s.view === "working" || s.view === "thread" ? "thread" : "focus", via: e.via ?? "pointer" };
    case "expand":
      return s.pinned ? s : { ...s, view: "thread" };
    case "collapse":
      if (s.pinned) return s;
      return s.view === "thread" ? { ...s, view: s.busy ? "working" : "focus" } : s;
    case "esc":
      // §6 ladder. A picker or popover takes Esc first (the component handles it before dispatching).
      if (s.pinned) return s; // Esc only blurs a pinned column.
      if (s.view === "thread") return { ...s, view: s.busy ? "working" : "focus" };
      if (s.view === "focus") return { ...s, view: s.busy ? "working" : "rest" };
      return s;
    case "send":
      return { ...s, busy: true, view: s.pinned ? s.view : "thread" };
    case "busy": {
      if (e.busy === s.busy) return s;
      if (e.busy) return { ...s, busy: true, view: s.pinned || s.view === "working" ? s.view : s.view === "rest" || s.view === "done" ? "working" : "thread" };
      // A run ended. Minimised, it shows the done capsule; otherwise the view stays.
      return { ...s, busy: false, view: s.view === "working" ? "done" : s.view };
    }
    case "stop":
      // Stop never unpins and never closes: the session's busy flag ends the run.
      return s;
    case "pin":
      return { ...s, pinned: true, view: "thread" };
    case "unpin":
      return s.pinned ? { ...s, pinned: false, view: "thread" } : s;
    case "outside":
      if (s.pinned) return s;
      if (s.view === "thread") return { ...s, view: s.busy ? "working" : "focus" };
      if (s.view === "focus") return s.busy ? { ...s, view: "working" } : e.draftEmpty ? { ...s, view: "rest" } : s;
      return s;
    case "openThread":
      return s.pinned ? s : { ...s, view: "thread", via: "pointer" };
    case "doneTimeout":
      return s.view === "done" ? { ...s, view: "rest" } : s;
    case "close":
      if (s.pinned) return s;
      return { ...s, view: s.busy ? "working" : "rest" };
  }
}

export type FocusTarget = "composer" | "expand" | "capsule" | "open" | "stop" | "view" | "blur" | null;

/**
 * Where focus goes after a transition (§12 item 9): →S6 focuses Open (Stop when Open is absent), →S0 the capsule,
 * →S1/S5 the composer. Esc in a pinned column blurs the composer. Null leaves focus where it is.
 */
export function focusTarget(prev: DockState, next: DockState, e: DockEvent, hasOpen = true): FocusTarget {
  if (e.type === "esc" && prev.pinned) return "blur";
  if (prev.view === next.view && prev.pinned === next.pinned) return null;
  switch (next.view) {
    case "working":
      return hasOpen ? "open" : "stop";
    case "rest":
      return "capsule";
    case "done":
      return prev.view === "working" ? "view" : null;
    case "focus":
    case "thread":
      return "composer";
  }
}

/**
 * The dock state with a synchronous dispatch: it returns the focus target of the transition, which the shell applies
 * after the commit (so the new control exists). Repeated events that change nothing return null.
 */
const ALWAYS = () => true;

export function useDockState(hasOpen: () => boolean = ALWAYS) {
  const [state, setState] = useState(DOCK_INITIAL);
  const ref = useRef(state);
  const dispatch = useCallback(
    (e: DockEvent): FocusTarget => {
      const prev = ref.current;
      const next = dockReducer(prev, e);
      const target = focusTarget(prev, next, e, hasOpen());
      if (next !== prev) {
        ref.current = next;
        setState(next);
      }
      return target;
    },
    [hasOpen],
  );
  return [state, dispatch, ref] as const;
}
