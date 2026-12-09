"use client";
/** Focus trap for dialogs (owner: A): Tab cycles inside, focus returns to the opener on unmount. */
import { useEffect, type RefObject } from "react";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Only the newest trap handles Tab (a save dialog over the item modal). */
const traps: HTMLElement[] = [];

/** True while a dialog holds focus; page-level shortcuts (Cmd+K) stand down. */
export function hasOpenTrap(): boolean {
  return traps.length > 0;
}

/** Inert, display:none and visibility:hidden elements cannot take focus, so Tab must skip them. */
function canFocus(el: HTMLElement, root: HTMLElement): boolean {
  if (el.closest("[inert]")) return false;
  for (let node: HTMLElement | null = el; node && node !== root.parentElement; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  }
  return true;
}

export function useFocusTrap(ref: RefObject<HTMLElement | null>, active = true, openerRef?: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = ref.current;
    if (!active || !root) return;
    traps.push(root);
    // A child's autofocus effect runs before this one, so a caller may pass the opener it saw at its own first render.
    const seen = openerRef?.current ?? document.activeElement;
    const opener = seen instanceof HTMLElement && !root.contains(seen) ? seen : null;
    if (!root.contains(document.activeElement)) (root.querySelector<HTMLElement>("[data-autofocus]") ?? root).focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || traps[traps.length - 1] !== root) return;
      const list = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => canFocus(el, root));
      if (list.length === 0) {
        e.preventDefault();
        root.focus();
        return;
      }
      const head = list[0]!;
      const tail = list[list.length - 1]!;
      const current = document.activeElement;
      if (e.shiftKey && (current === head || current === root)) {
        e.preventDefault();
        tail.focus();
      } else if (!e.shiftKey && current === tail) {
        e.preventDefault();
        head.focus();
      } else if (current instanceof Node && !root.contains(current)) {
        e.preventDefault();
        head.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const i = traps.lastIndexOf(root);
      if (i >= 0) traps.splice(i, 1);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [ref, active, openerRef]);
}
