"use client";
/**
 * Measures the chrome the canvas dock must yield to, from the DOM, without reaching into the agent layer: the open
 * chat dock (`[data-testid="agent-dock"]`, portalled to <body>; its width from the right edge when it is a side panel)
 * and the bottom chrome band (the canvas toolbar and the agent dock's pill, panel, cost confirm and generation status). Dock v2 portals its pill and
 * panel to `[data-agent-dock-root]` under <body>, so they are found from the document, not the host. A pinned dock
 * (`data-pinned`) counts as chat width, not band; a dock hidden under a phone sheet counts as nothing.
 * Re-measured on DOM changes, resizes, finished transitions and size changes of the dock's parts.
 */
import { useEffect, useState, type RefObject } from "react";
import type { ChromeBand } from "./layout";

export interface ChromeMeasure {
  chatWidth: number;
  chrome: ChromeBand | null;
}

const EMPTY: ChromeMeasure = { chatWidth: 0, chrome: null };
const DOCK_ROOT = "[data-agent-dock-root]";
const DOCK_PARTS = '[data-testid="agent-pill"], [data-testid="agent-panel"], [data-testid="estimate-confirm"], [data-testid="generation-status"]';

/** The dock parts that sit in the bottom band: none while the dock is pinned (chat width) or hidden. */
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
    // Only the pinned column takes width. The floating dock and the phone sheet lie over the canvas, wherever their
    // box starts (review rail BLOCK 1: a floating dock inset past the rail read as a 1,376 px column).
    if (chat.hasAttribute("data-pinned") && r.width > 0 && r.left > h.left + 1) chatWidth = Math.max(0, Math.round(h.right - r.left));
  }
  // The canvas tools left the bottom band for the left rail (2026-12-11): only the chat box parts remain.
  const parts = [...host.querySelectorAll<HTMLElement>('[data-testid="prompt-bar"]'), ...dockParts(doc)];
  let band: ChromeBand | null = null;
  for (const el of parts) {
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
    const doc = host.ownerDocument;
    let raf = 0;
    // The dock's root mounts after this effect: watch it (and the size of its parts) once it is found.
    const watched = new WeakSet<Element>();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => update());
    const watchDock = () => {
      for (const root of doc.querySelectorAll<HTMLElement>(DOCK_ROOT)) {
        if (!watched.has(root)) {
          watched.add(root);
          dockMo?.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-dock-view", "data-pinned", "data-kind", "data-testid"] });
        }
        // DockShell sets the aside's inline visibility in its own later commit (audit 2026-12-15): watch that style alone.
        const aside = root.querySelector<HTMLElement>("aside");
        if (aside && !watched.has(aside)) {
          watched.add(aside);
          shown.set(aside, aside.style.visibility);
          asideMo?.observe(aside, { attributes: true, attributeFilter: ["style"] });
        }
        for (const el of root.querySelectorAll<HTMLElement>(DOCK_PARTS)) {
          if (watched.has(el)) continue;
          watched.add(el);
          ro?.observe(el);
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
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver(update);
    const dockMo = typeof MutationObserver === "undefined" ? null : new MutationObserver(update);
    // Only a change of visibility measures again, not every animated style write.
    const shown = new WeakMap<HTMLElement, string>();
    const asideMo = typeof MutationObserver === "undefined" ? null : new MutationObserver((records) => {
      let changed = false;
      for (const r of records) {
        const el = r.target as HTMLElement;
        if (shown.get(el) !== el.style.visibility) {
          shown.set(el, el.style.visibility);
          changed = true;
        }
      }
      if (changed) update();
    });
    update();
    mo?.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    // The chat dock is portalled to <body>: watch body's own children too, and its slide-in transition.
    const body = doc.body;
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
