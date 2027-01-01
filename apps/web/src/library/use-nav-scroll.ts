import { useLayoutEffect, useRef } from "react";

const keyboardFocus = () => document.activeElement?.matches(":focus-visible")
  && document.activeElement.closest(".browse-nav, .browse-tray");

export function useNavScroll(route: string, menu: boolean, closeMenu: () => void) {
  const ref = useRef<HTMLElement>(null), previousRoute = useRef(route);
  useLayoutEffect(() => {
    const header = ref.current;
    if (!header) return;
    header.removeAttribute("data-hidden");
    const navigating = previousRoute.current !== route;
    previousRoute.current = route;
    if (menu) {
      if (navigating) closeMenu();
      return;
    }

    const root = document.documentElement;
    const limit = () => Math.max(0, root.scrollHeight - window.innerHeight);
    const position = (max: number) => Math.min(max, Math.max(0, window.scrollY));
    let last = position(limit()), width = root.clientWidth, travel = 0;
    let frame: number | undefined, reset = false;
    const read = () => {
      frame = undefined;
      // Clamp both samples to the current range. Neither bounce nor a shorter page is a reversal.
      const max = limit(), y = position(max), delta = y - Math.min(last, max);
      const rebase = reset || width !== root.clientWidth || root.style.overflow === "hidden";
      last = y;
      width = root.clientWidth;
      reset = false;
      if (y <= header.offsetHeight || keyboardFocus()) {
        header.removeAttribute("data-hidden");
        travel = 0;
      } else if (rebase) {
        travel = 0;
      } else if (delta) {
        travel = (travel * delta < 0 ? 0 : travel) + delta;
        if (travel <= -6) header.removeAttribute("data-hidden");
        if (travel >= 10 && !header.hasAttribute("data-hidden")
          && !document.querySelector('.browse-tray [aria-expanded="true"]')) {
          header.setAttribute("data-hidden", "");
        }
      }
    };
    const schedule = () => { frame ??= requestAnimationFrame(read); };
    // Focus and history restoration can move the page without a scroll gesture.
    const restore = () => { reset = true; schedule(); };
    const focus = () => {
      if (keyboardFocus()) header.removeAttribute("data-hidden");
      else if (!header.contains(document.activeElement)) restore();
    };
    if (navigating) restore();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("popstate", restore);
    document.addEventListener("focusin", focus);
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("popstate", restore);
      document.removeEventListener("focusin", focus);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [route, menu, closeMenu]);
  return ref;
}
