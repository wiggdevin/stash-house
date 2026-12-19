"use client";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";

interface EdgeFade { start: boolean; end: boolean }
const FADE = 24, NONE: EdgeFade = { start: false, end: false };
const sameFade = (a: EdgeFade, b: EdgeFade) => a.start === b.start && a.end === b.end;

function linearFade(dir: "right" | "bottom", start: boolean, end: boolean): CSSProperties | undefined {
  if (!start && !end) return undefined;
  const mask = `linear-gradient(to ${dir}, ${start ? `transparent, #000 ${FADE}px` : "#000"}, ${end ? `#000 calc(100% - ${FADE}px), transparent` : "#000"})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

function observeScroll(el: HTMLElement, update: () => void, opts: MutationObserverInit): () => void {
  update();
  el.addEventListener("scroll", update, { passive: true });
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
  const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(update) : null;
  ro?.observe(el); mo?.observe(el, opts);
  return () => { el.removeEventListener("scroll", update); ro?.disconnect(); mo?.disconnect(); };
}

const axisFade = (pos: number, size: number, client: number): EdgeFade => {
  const more = size - client;
  return { start: more > 1 && pos > 1, end: more > 1 && pos < more - 1 };
};

export const fadeMask = ({ start, end }: EdgeFade) => linearFade("right", start, end);
export const fadeMaskY = ({ start, end }: EdgeFade) => linearFade("bottom", start, end);
export const bottomFadeMask = (more: boolean): CSSProperties | undefined => {
  if (!more) return undefined;
  const mask = `linear-gradient(to bottom, #000 calc(100% - ${FADE}px), transparent)`;
  return { maskImage: mask, WebkitMaskImage: mask };
};
export const edgeFadeOf = (el: Pick<HTMLElement, "scrollLeft" | "scrollWidth" | "clientWidth">) => axisFade(el.scrollLeft, el.scrollWidth, el.clientWidth);
export const edgeFadeOfY = (el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">) => axisFade(el.scrollTop, el.scrollHeight, el.clientHeight);
export const moreBelow = (el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">) => el.scrollHeight - el.scrollTop - el.clientHeight > 4;

function useScrollValue<T extends HTMLElement, V>(init: V, read: (el: T) => V, same: (a: V, b: V) => boolean) {
  const [el, ref] = useState<T | null>(null), [val, setVal] = useState<V>(init);
  useEffect(() => (el ? observeScroll(el, () => setVal((cur) => { const n = read(el); return same(cur, n) ? cur : n; }), { childList: true, subtree: true, characterData: true }) : undefined), [el]); // eslint-disable-line react-hooks/exhaustive-deps
  return { ref, el, val };
}

export function useEdgeFade<T extends HTMLElement>() {
  const ref = useRef<T>(null), [fade, setFade] = useState<EdgeFade>(NONE);
  const update = useCallback(() => { const el = ref.current; if (el) setFade((f) => { const n = edgeFadeOf(el); return sameFade(f, n) ? f : n; }); }, []);
  useEffect(() => (ref.current ? observeScroll(ref.current, update, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "class"] }) : undefined), [update]);
  return { ref, fade, update };
}
export function useMoreBelow<T extends HTMLElement>() { const { ref, el, val: more } = useScrollValue<T, boolean>(false, moreBelow, Object.is); return { ref, el, more }; }
export function useEdgeFadeY<T extends HTMLElement>() { const { ref, val: fade } = useScrollValue<T, EdgeFade>(NONE, edgeFadeOfY, sameFade); return { ref, fade }; }
