"use client";
import { useEffect, useState, type RefObject } from "react";
import type { ChromeBand } from "./layout";
import { on } from "./utils";

export interface ChromeMeasure { chatWidth: number; chrome: ChromeBand | null }
const EMPTY: ChromeMeasure = { chatWidth: 0, chrome: null }, DOCK_ROOT = "[data-agent-dock-root]";
const DOCK_PARTS = '[data-testid="agent-pill"], [data-testid="agent-panel"], [data-testid="estimate-confirm"], [data-testid="generation-status"]';

export function measure(host: HTMLElement): ChromeMeasure {
  const h = host.getBoundingClientRect();
  if (!h.width) return EMPTY;
  const doc = host.ownerDocument, chat = doc.querySelector<HTMLElement>('[data-testid="agent-dock"]');
  let chatWidth = 0, band: ChromeBand | null = null;
  if (chat && chat.style.visibility !== "hidden" && chat.hasAttribute("data-pinned")) {
    const r = chat.getBoundingClientRect();
    if (r.width > 0 && r.left > h.left + 1) chatWidth = Math.max(0, Math.round(h.right - r.left));
  }
  const els = [...host.querySelectorAll<HTMLElement>('[data-testid="prompt-bar"]')];
  for (const root of doc.querySelectorAll<HTMLElement>(DOCK_ROOT)) {
    const aside = root.querySelector<HTMLElement>("aside");
    if (aside && !aside.hasAttribute("data-pinned") && aside.style.visibility !== "hidden") els.push(...root.querySelectorAll<HTMLElement>(DOCK_PARTS));
  }
  for (const el of els) {
    const r = el?.getBoundingClientRect();
    if (!r?.width || !r.height) continue;
    const b = { left: r.left - h.left, right: r.right - h.left, top: r.top - h.top };
    band = band ? { left: Math.min(band.left, b.left), right: Math.max(band.right, b.right), top: Math.min(band.top, b.top) } : b;
  }
  return { chatWidth, chrome: band };
}

const same = (a: ChromeMeasure, b: ChromeMeasure) =>
  a.chatWidth === b.chatWidth && (a.chrome === b.chrome || (!!a.chrome && !!b.chrome && Math.round(a.chrome.left) === Math.round(b.chrome.left) && Math.round(a.chrome.right) === Math.round(b.chrome.right) && Math.round(a.chrome.top) === Math.round(b.chrome.top)));

export function useChrome(hostRef: RefObject<HTMLElement | null>): ChromeMeasure {
  const [m, setM] = useState<ChromeMeasure>(EMPTY);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const doc = host.ownerDocument, body = doc.body, watched = new WeakSet<Element>(), shown = new WeakMap<HTMLElement, string>();
    let raf = 0;
    const MO = typeof MutationObserver === "undefined" ? null : MutationObserver;
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => update());
    const watchDock = () => {
      for (const root of doc.querySelectorAll<HTMLElement>(DOCK_ROOT)) {
        if (!watched.has(root)) { watched.add(root); dockMo?.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-dock-view", "data-pinned", "data-kind", "data-testid"] }); }
        const aside = root.querySelector<HTMLElement>("aside");
        if (aside && !watched.has(aside)) { watched.add(aside); shown.set(aside, aside.style.visibility); asideMo?.observe(aside, { attributes: true, attributeFilter: ["style"] }); }
        for (const el of root.querySelectorAll<HTMLElement>(DOCK_PARTS)) if (!watched.has(el)) (watched.add(el), ro?.observe(el));
      }
    };
    const update = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { watchDock(); const next = measure(host); setM((prev) => (same(prev, next) ? prev : next)); }); };
    const mo = MO ? new MO(update) : null, dockMo = MO ? new MO(update) : null;
    const asideMo = MO ? new MO((recs) => { if (recs.some((r) => { const el = r.target as HTMLElement; return shown.get(el) !== el.style.visibility && (shown.set(el, el.style.visibility), true); })) update(); }) : null;
    update();
    mo?.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    mo?.observe(body, { childList: true });
    const off = on([window, "resize", update], [host, "transitionend", update], [body, "transitionend", update], [body, "animationend", update]);
    return () => { cancelAnimationFrame(raf); mo?.disconnect(); dockMo?.disconnect(); asideMo?.disconnect(); ro?.disconnect(); off(); };
  }, [hostRef]);
  return m;
}
