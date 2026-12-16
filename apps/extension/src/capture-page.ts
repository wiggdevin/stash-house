/**
 * Page-side helpers for captures, injected with chrome.scripting.executeScript. Each function is self-contained (it is
 * serialised; no imports, no outer variables). They run in the extension's isolated world, so the state they keep on
 * `window` is invisible to the page and survives between calls on the same page.
 */

export interface PageMetrics {
  docH: number;
  viewH: number;
  viewW: number;
  scrollX: number;
  scrollY: number;
}

/**
 * One step of a full-page capture.
 * - "begin": remember the scroll position, scroll-behavior, scrollbar-width and scroll-snap-type; turn snapping off;
 *   hide the page scrollbar (a macOS overlay thumb shows up in frames taken right after a scroll); returns the page
 *   size, measured with the scrollbar gone.
 * - "scroll": jump (no smooth scroll) to `y`, wait two frames, return the scroll position reached.
 * - "hideFixed": hide fixed and sticky elements (after the first frame, so headers are not repeated down the page).
 * - "end": show them again and restore the scroll position, scroll-behavior, scrollbar-width and scroll-snap-type.
 */
export async function captureStep(action: "begin" | "scroll" | "hideFixed" | "end", y = 0): Promise<PageMetrics | number | null> {
  type Saved = { x: number; y: number; root: [string, string, string][]; hidden: [HTMLElement, string, string][] };
  const w = window as unknown as { __stashCapture?: Saved };
  const root = document.documentElement;
  const frames = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  if (action === "begin") {
    // Snapping off too: a snapping root would move each requested scroll to a snap point and leave undrawn bands.
    const set: [string, string][] = [["scroll-behavior", "auto"], ["scrollbar-width", "none"], ["scroll-snap-type", "none"]];
    w.__stashCapture = { x: scrollX, y: scrollY, root: set.map(([k]) => [k, root.style.getPropertyValue(k), root.style.getPropertyPriority(k)]), hidden: [] };
    for (const [k, v] of set) root.style.setProperty(k, v, "important");
    await frames();
    const docH = Math.max(root.scrollHeight, document.body?.scrollHeight ?? 0);
    return { docH, viewH: innerHeight, viewW: innerWidth, scrollX, scrollY };
  }
  const s = w.__stashCapture;
  if (action === "scroll") {
    scrollTo({ left: s?.x ?? 0, top: y, behavior: "instant" });
    await frames();
    return scrollY;
  }
  if (action === "hideFixed") {
    if (!s) return null;
    for (const el of document.querySelectorAll<HTMLElement>("body *")) {
      const pos = getComputedStyle(el).position;
      if (pos !== "fixed" && pos !== "sticky") continue;
      s.hidden.push([el, el.style.getPropertyValue("visibility"), el.style.getPropertyPriority("visibility")]);
      el.style.setProperty("visibility", "hidden", "important");
    }
    await frames();
    return null;
  }
  // end
  if (s) {
    for (const [el, v, p] of s.hidden) {
      if (v) el.style.setProperty("visibility", v, p);
      else el.style.removeProperty("visibility");
    }
    scrollTo({ left: s.x, top: s.y, behavior: "instant" });
    for (const [k, v, p] of s.root) {
      if (v) root.style.setProperty(k, v, p);
      else root.style.removeProperty(k);
    }
    delete w.__stashCapture;
  }
  return null;
}

/**
 * Let the person drag a region over the page. A closed shadow root holds the overlay, so page CSS cannot reach it.
 * The page dims to 40%, the cursor is a crosshair, a label shows the size. Release (or Enter) confirms, Esc cancels.
 * Resolves with the region in viewport CSS px, after the overlay is gone from the screen, or null when cancelled.
 */
export function pickRegion(): Promise<{ x: number; y: number; w: number; h: number; viewH: number } | null> {
  return new Promise((resolve) => {
    // A pick already running on this page (a second Alt+Shift+R, or Region in the panel) ends as cancelled, so its
    // dimmed layer is never in this pick's frame: the newest request wins.
    const earlier = (globalThis as { __stashPickCancel?: () => void }).__stashPickCancel;
    if (earlier) earlier();
    else document.querySelector("stash-house-region")?.remove();
    const host = document.createElement("stash-house-region");
    host.style.cssText = "all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; display: block !important;";
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>
      :host { all: initial; }
      .layer { position: fixed; inset: 0; cursor: crosshair; background: rgba(0,0,0,.4); }
      .box { position: fixed; display: none; outline: 1px solid #fff; box-shadow: 0 0 0 9999px rgba(0,0,0,.4); background: transparent; }
      .layer.dragging { background: transparent; }
      .size { position: fixed; display: none; font: 500 12px/1 ui-sans-serif, system-ui, sans-serif; color: #fff; background: rgba(0,0,0,.72); padding: 4px 6px; border-radius: 4px; pointer-events: none; }
      .hint { position: fixed; top: 16px; left: 50%; transform: translateX(-50%); font: 500 13px/1.2 ui-sans-serif, system-ui, sans-serif; color: #fff; background: rgba(0,0,0,.72); padding: 8px 12px; border-radius: 8px; pointer-events: none; }
    </style><div class="layer"></div><div class="box"></div><div class="size"></div><div class="hint">Drag to capture a region. Esc cancels.</div>`;
    const layer = root.querySelector<HTMLElement>(".layer")!;
    const box = root.querySelector<HTMLElement>(".box")!;
    const size = root.querySelector<HTMLElement>(".size")!;
    let start: { x: number; y: number } | null = null;
    let rect = { x: 0, y: 0, w: 0, h: 0 };
    const done = (r: typeof rect | null) => {
      delete (globalThis as { __stashPickCancel?: () => void }).__stashPickCancel;
      removeEventListener("keydown", onKey, true);
      host.remove();
      // Two frames so the overlay is off the screen before the worker captures it.
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(r && r.w >= 4 && r.h >= 4 ? { ...r, viewH: innerHeight } : null)));
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") done(null);
      else if (e.key === "Enter" && rect.w > 0) done(rect);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    layer.addEventListener("pointerdown", (e) => {
      if (!e.isTrusted) return;
      start = { x: e.clientX, y: e.clientY };
      layer.setPointerCapture(e.pointerId);
      layer.classList.add("dragging");
      box.style.display = size.style.display = "block";
    });
    layer.addEventListener("pointermove", (e) => {
      if (!start) return;
      rect = { x: Math.min(start.x, e.clientX), y: Math.min(start.y, e.clientY), w: Math.abs(e.clientX - start.x), h: Math.abs(e.clientY - start.y) };
      Object.assign(box.style, { left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.w}px`, height: `${rect.h}px` });
      size.textContent = `${Math.round(rect.w)} × ${Math.round(rect.h)}`;
      Object.assign(size.style, { left: `${rect.x}px`, top: `${Math.max(0, rect.y - 24)}px` });
    });
    layer.addEventListener("pointerup", (e) => {
      if (start && e.isTrusted) done(rect);
    });
    addEventListener("keydown", onKey, true);
    // The worker's way to end the pick (cancelPick); it lives in the extension's isolated world, out of the page's reach.
    (globalThis as { __stashPickCancel?: () => void }).__stashPickCancel = () => done(null);
    document.documentElement.append(host);
  });
}

/** Ends a running region pick as if the person pressed Esc (the tab changed under it; real-Chrome D3). */
export function cancelPick(): boolean {
  const cancel = (globalThis as { __stashPickCancel?: () => void }).__stashPickCancel;
  if (cancel) cancel();
  else document.querySelector("stash-house-region")?.remove();
  return !!cancel;
}
