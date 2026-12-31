"use client";
import { useEffect, type RefObject } from "react";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const traps: HTMLElement[] = [];
const pendingOpeners = new WeakMap<HTMLElement, HTMLElement>();
export const hasOpenTrap = () => traps.length > 0;

function canFocus(el: HTMLElement, root: HTMLElement): boolean {
  if (el.hidden || el.closest("[inert], [hidden]")) return false;
  for (let node: HTMLElement | null = el; node && node !== root.parentElement; node = node.parentElement) {
    const s = getComputedStyle(node);
    if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse") return false;
  }
  return true;
}

export function useFocusTrap(ref: RefObject<HTMLElement | null>, active = true, openerRef?: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = ref.current;
    if (!active || !root) return;
    traps.push(root);
    const seen = openerRef?.current ?? pendingOpeners.get(root) ?? document.activeElement;
    pendingOpeners.delete(root);
    const opener = seen instanceof HTMLElement && !root.contains(seen) ? seen : null;
    if (!root.contains(document.activeElement)) (root.querySelector<HTMLElement>("[data-autofocus]") ?? root).focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || traps[traps.length - 1] !== root) return;
      const list = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => canFocus(el, root));
      if (!list.length) { e.preventDefault(); root.focus(); return; }
      const head = list[0]!, tail = list[list.length - 1]!, cur = document.activeElement;
      if (e.shiftKey && (cur === head || cur === root)) { e.preventDefault(); tail.focus(); }
      else if ((!e.shiftKey && cur === tail) || (cur instanceof Node && !root.contains(cur))) { e.preventDefault(); head.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const i = traps.lastIndexOf(root);
      if (i >= 0) traps.splice(i, 1);
      if (!opener?.isConnected) return;
      // A replacement dialog can take focus before the old effect cleans up.
      // Pass it the return target without stealing focus. A parent trap already
      // on the stack should still get the normal return to its opener control.
      const next = document.activeElement?.closest<HTMLElement>('[role="dialog"]');
      if (next && next !== root && !traps.includes(next) && !next.contains(opener)) {
        pendingOpeners.set(next, opener);
      } else {
        opener.focus({ preventScroll: true });
      }
    };
  }, [ref, active, openerRef]);
}
