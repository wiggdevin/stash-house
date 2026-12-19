"use client";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";

interface EdgeFade {
  start: boolean;
  end: boolean;
}

const FADE = 24;

function linearFade(dir: "right" | "bottom", start: boolean, end: boolean): CSSProperties | undefined {
  if (!start && !end) return undefined;
  const mask = `linear-gradient(to ${dir}, ${start ? `transparent, #000 ${FADE}px` : "#000"}, ${end ? `#000 calc(100% - ${FADE}px), transparent` : "#000"})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

function observeScroll(el: HTMLElement, update: () => void, opts: MutationObserverInit): () => void {
  update();
  el.addEventListener("scroll", update, { passive: true });
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
  ro?.observe(el);
  const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(update) : null;
  mo?.observe(el, opts);
  return () => {
    el.removeEventListener("scroll", update);
    ro?.disconnect();
    mo?.disconnect();
  };
}

export const fadeMask = ({ start, end }: EdgeFade) => linearFade("right", start, end);
export const fadeMaskY = ({ start, end }: EdgeFade) => linearFade("bottom", start, end);
export function bottomFadeMask(more: boolean): CSSProperties | undefined {
  if (!more) return undefined;
  const mask = `linear-gradient(to bottom, #000 calc(100% - ${FADE}px), transparent)`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

export function edgeFadeOf(el: Pick<HTMLElement, "scrollLeft" | "scrollWidth" | "clientWidth">): EdgeFade {
  const more = el.scrollWidth - el.clientWidth;
  return { start: more > 1 && el.scrollLeft > 1, end: more > 1 && el.scrollLeft < more - 1 };
}

export function edgeFadeOfY(el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">): EdgeFade {
  const more = el.scrollHeight - el.clientHeight;
  return { start: more > 1 && el.scrollTop > 1, end: more > 1 && el.scrollTop < more - 1 };
}

export const moreBelow = (el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">) =>
  el.scrollHeight - el.scrollTop - el.clientHeight > 4;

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
    return el ? observeScroll(el, update, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "class"] }) : undefined;
  }, [update]);
  return { ref, fade, update };
}

export function useMoreBelow<T extends HTMLElement>() {
  const [el, ref] = useState<T | null>(null);
  const [more, setMore] = useState(false);
  useEffect(() => (el ? observeScroll(el, () => setMore(moreBelow(el)), { childList: true, subtree: true, characterData: true }) : undefined), [el]);
  return { ref, el, more };
}

export function useEdgeFadeY<T extends HTMLElement>() {
  const [el, ref] = useState<T | null>(null);
  const [fade, setFade] = useState<EdgeFade>({ start: false, end: false });
  useEffect(() => {
    if (!el) return;
    const update = () => {
      const next = edgeFadeOfY(el);
      setFade((f) => (f.start === next.start && f.end === next.end ? f : next));
    };
    return observeScroll(el, update, { childList: true, subtree: true, characterData: true });
  }, [el]);
  return { ref, fade };
}
