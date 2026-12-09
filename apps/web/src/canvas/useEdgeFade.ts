"use client";
/**
 * A scroll row's edge fade (review design/1d WARN 13): a 24px mask on each side that has more to scroll to, so a phone
 * toolbar that scrolls says so. No fade when everything fits.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";

export interface EdgeFade {
  start: boolean;
  end: boolean;
}

const FADE = 24;

export function fadeMask({ start, end }: EdgeFade): CSSProperties | undefined {
  if (!start && !end) return undefined;
  const mask = `linear-gradient(to right, ${start ? `transparent, #000 ${FADE}px` : "#000"}, ${end ? `#000 calc(100% - ${FADE}px), transparent` : "#000"})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

export function edgeFadeOf(el: Pick<HTMLElement, "scrollLeft" | "scrollWidth" | "clientWidth">): EdgeFade {
  const more = el.scrollWidth - el.clientWidth;
  return { start: more > 1 && el.scrollLeft > 1, end: more > 1 && el.scrollLeft < more - 1 };
}

export function useEdgeFade<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [fade, setFade] = useState<EdgeFade>({ start: false, end: false });
  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const next = edgeFadeOf(el);
    setFade((f) => (f.start === next.start && f.end === next.end ? f : next));
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    update();
    el.addEventListener("scroll", update, { passive: true });
    // The row's own size, and tools that show or hide (which change only the scroll width).
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(el);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(update) : null;
    mo?.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "class"] });
    return () => {
      el.removeEventListener("scroll", update);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [update]);
  return { ref, fade, update };
}

/** Rows below the fold (review design/1d NIT 22): true while a vertical scroller has more under its bottom edge. */
export function moreBelow(el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight > 4;
}

/** A 24px bottom mask while there is more to scroll to. */
export function bottomFadeMask(more: boolean): CSSProperties | undefined {
  if (!more) return undefined;
  const mask = `linear-gradient(to bottom, #000 calc(100% - ${FADE}px), transparent)`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

/** Keeps `more` current on scroll, on a size change and when the content changes (not only on scroll). A callback ref,
 * so a scroller that mounts later (an Inspector opened after it was collapsed) is still watched. */
export function useMoreBelow<T extends HTMLElement>() {
  const [el, ref] = useState<T | null>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    if (!el) return;
    const update = () => setMore(moreBelow(el));
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(el);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(update) : null;
    mo?.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      el.removeEventListener("scroll", update);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [el]);
  return { ref, el, more };
}

/** A vertical scroller's edges (review design/2y WARN 8): which ends have more to scroll to. */
export function edgeFadeOfY(el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">): EdgeFade {
  const more = el.scrollHeight - el.clientHeight;
  return { start: more > 1 && el.scrollTop > 1, end: more > 1 && el.scrollTop < more - 1 };
}

/** A 24px mask at the top and/or bottom of a vertical scroller while there is more that way. */
export function fadeMaskY({ start, end }: EdgeFade): CSSProperties | undefined {
  if (!start && !end) return undefined;
  const mask = `linear-gradient(to bottom, ${start ? `transparent, #000 ${FADE}px` : "#000"}, ${end ? `#000 calc(100% - ${FADE}px), transparent` : "#000"})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

/** Keeps a vertical scroller's edge fade current (scroll, size, content). A callback ref: the scroller may mount late. */
export function useEdgeFadeY<T extends HTMLElement>() {
  const [el, ref] = useState<T | null>(null);
  const [fade, setFade] = useState<EdgeFade>({ start: false, end: false });
  useEffect(() => {
    if (!el) return;
    const update = () => {
      const next = edgeFadeOfY(el);
      setFade((f) => (f.start === next.start && f.end === next.end ? f : next));
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(el);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(update) : null;
    mo?.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      el.removeEventListener("scroll", update);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [el]);
  return { ref, fade };
}
