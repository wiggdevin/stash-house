"use client";
import { useEffect, useState, type RefObject } from "react";
import type { ChromeBand } from "./layout";

export interface ChromeMeasure { chatWidth: number; chrome: ChromeBand | null }

const EMPTY: ChromeMeasure = { chatWidth: 0, chrome: null };
const DOCK_ROOT = "[data-agent-dock-root]";
const DOCK_PARTS = '[data-testid="agent-pill"], [data-testid="agent-panel"], [data-testid="estimate-confirm"], [data-testid="generation-status"]';

function dockParts(doc: Document): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const root of doc.querySelectorAll<HTMLElement>(DOCK_ROOT)) {
    const aside = root.querySelector<HTMLElement>("aside");
    if (!aside || aside.hasAttribute("data-pinned") || aside.style.visibility === "hidden") continue;
    out.push(...root.querySelectorAll<HTMLElement>(DOCK_PARTS));
  }
  return out;
}

export function measure(host: HTMLElement): ChromeMeasure {
  const h = host.getBoundingClientRect();
  if (!h.width) return EMPTY;
  const doc = host.ownerDocument;
  let chatWidth = 0;
  const chat = doc.querySelector<HTMLElement>('[data-testid="agent-dock"]');
  if (chat && chat.style.visibility !== "hidden") {
    const r = chat.getBoundingClientRect();
    if (chat.hasAttribute("data-pinned") && r.width > 0 && r.left > h.left + 1) chatWidth = Math.max(0, Math.round(h.right - r.left));
  }
  let band: ChromeBand | null = null;
  for (const el of [...host.querySelectorAll<HTMLElement>('[data-testid="prompt-bar"]'), ...dockParts(doc)]) {
    const r = el?.getBoundingClientRect();
    if (!r || !r.width || !r.height) continue;
    const b = { left: r.left - h.left, right: r.right - h.left, top: r.top - h.top };
    band = band ? { left: Math.min(band.left, b.left), right: Math.max(band.right, b.right), top: Math.min(band.top, b.top) } : b;
  }
  return { chatWidth, chrome: band };
}

const same = (a: ChromeMeasure, b: ChromeMeasure) =>
  a.chatWidth === b.chatWidth &&
  (a.chrome === b.chrome ||
    (!!a.chrome && !!b.chrome && Math.round(a.chrome.left) === Math.round(b.chrome.left) && Math.round(a.chrome.right) === Math.round(b.chrome.right) && Math.round(a.chrome.top) === Math.round(b.chrome.top)));

export function useChrome(hostRef: RefObject<HTMLElement | null>): ChromeMeasure {
  const [m, setM] = useState<ChromeMeasure>(EMPTY);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const doc = host.ownerDocument, body = doc.body;
    let raf = 0;
    const watched = new WeakSet<Element>(), shown = new WeakMap<HTMLElement, string>();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => update());
    const watchDock = () => {
      for (const root of doc.querySelectorAll<HTMLElement>(DOCK_ROOT)) {
        if (!watched.has(root)) {
          watched.add(root);
          dockMo?.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-dock-view", "data-pinned", "data-kind", "data-testid"] });
        }
        const aside = root.querySelector<HTMLElement>("aside");
        if (aside && !watched.has(aside)) {
          watched.add(aside);
          shown.set(aside, aside.style.visibility);
          asideMo?.observe(aside, { attributes: true, attributeFilter: ["style"] });
        }
        for (const el of root.querySelectorAll<HTMLElement>(DOCK_PARTS)) {
          if (!watched.has(el)) (watched.add(el), ro?.observe(el));
        }
      }
    };
    const update = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        watchDock();
        const next = measure(host);
        setM((prev) => (same(prev, next) ? prev : next));
      });
    };
    const MO = typeof MutationObserver === "undefined" ? null : MutationObserver;
    const mo = MO ? new MO(update) : null;
    const dockMo = MO ? new MO(update) : null;
    const asideMo = MO ? new MO((records) => {
      let changed = false;
      for (const r of records) {
        const el = r.target as HTMLElement;
        if (shown.get(el) !== el.style.visibility) (shown.set(el, el.style.visibility), (changed = true));
      }
      if (changed) update();
    }) : null;
    update();
    mo?.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    mo?.observe(body, { childList: true });
    window.addEventListener("resize", update);
    host.addEventListener("transitionend", update);
    body.addEventListener("transitionend", update);
    body.addEventListener("animationend", update);
    return () => {
      cancelAnimationFrame(raf);
      mo?.disconnect();
      dockMo?.disconnect();
      asideMo?.disconnect();
      ro?.disconnect();
      window.removeEventListener("resize", update);
      host.removeEventListener("transitionend", update);
      body.removeEventListener("transitionend", update);
      body.removeEventListener("animationend", update);
    };
  }, [hostRef]);
  return m;
}
