import { on } from "./utils";

/** How long after the last sideways slide a history step still counts as that slide. */
export const SWIPE_BACK_MS = 2000;

interface TraverseEvent extends Event { navigationType?: string; userInitiated?: boolean }

/** True when something from `t` up to the page can still scroll that way, so the slide belongs to it. */
export function canScrollBy(t: Element, axis: "x" | "y", delta: number, within: Element | null = null): boolean {
  for (let n: Element | null = t; n && n !== within?.parentElement; n = n.parentElement) {
    const x = axis === "x", max = x ? n.scrollWidth - n.clientWidth : n.scrollHeight - n.clientHeight, at = x ? n.scrollLeft : n.scrollTop;
    if (max > 0 && (delta > 0 ? at < max - 0.5 : at > 0) && ["auto", "scroll"].includes(getComputedStyle(n)[x ? "overflowX" : "overflowY"])) return true;
  }
  return false;
}

/**
 * The backstop for a trackpad slide the browser still reads as Back or Forward: a history step that comes right after a
 * sideways slide, with no key, press or move out of the page between them, is refused. A real Back button, a shortcut or
 * a link always has one of those first, so it goes through, and so does a step the app itself takes. The browser lets a page
 * refuse only once per click or key, so this backs up the wheel stops and does not replace them.
 */
export function guardSwipeBack(): () => void {
  let slid = 0;
  const clear = () => { slid = 0; };
  const nav = (window as unknown as { navigation?: EventTarget }).navigation;
  return on(
    [window, "wheel", ((e: WheelEvent) => { if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) slid = Date.now(); }) as EventListener, { capture: true, passive: true }],
    [window, "keydown", clear, true], [window, "pointerdown", clear, true], [document.documentElement, "mouseleave", clear],
    ...(nav ? [[nav, "navigate", ((e: TraverseEvent) => { if (e.navigationType === "traverse" && e.userInitiated && e.cancelable && Date.now() - slid < SWIPE_BACK_MS) e.preventDefault(); }) as EventListener] as [EventTarget, string, EventListener]] : []),
  );
}
