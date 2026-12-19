// Self-contained functions injected with chrome.scripting.executeScript (no outer imports/vars).
export interface PageMetrics { docH: number; viewH: number; viewW: number; scrollX: number; scrollY: number; }

export async function captureStep(action: "begin" | "scroll" | "hideFixed" | "end", y = 0): Promise<PageMetrics | number | null> {
  type Saved = { x: number; y: number; root: [string, string, string][]; hidden: [HTMLElement, string, string][] };
  const w = window as unknown as { __stashCapture?: Saved };
  const root = document.documentElement;
  const frames = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  if (action === "begin") {
    const set: [string, string][] = [["scroll-behavior", "auto"], ["scrollbar-width", "none"], ["scroll-snap-type", "none"]];
    w.__stashCapture = { x: scrollX, y: scrollY, root: set.map(([k]) => [k, root.style.getPropertyValue(k), root.style.getPropertyPriority(k)]), hidden: [] };
    for (const [k, v] of set) root.style.setProperty(k, v, "important");
    await frames();
    return { docH: Math.max(root.scrollHeight, document.body?.scrollHeight ?? 0), viewH: innerHeight, viewW: innerWidth, scrollX, scrollY };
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
  if (s) {
    for (const [el, v, p] of s.hidden) v ? el.style.setProperty("visibility", v, p) : el.style.removeProperty("visibility");
    scrollTo({ left: s.x, top: s.y, behavior: "instant" });
    for (const [k, v, p] of s.root) v ? root.style.setProperty(k, v, p) : root.style.removeProperty(k);
    delete w.__stashCapture;
  }
  return null;
}

export function pickRegion(): Promise<{ x: number; y: number; w: number; h: number; viewH: number } | null> {
  return new Promise((resolve) => {
    const g = globalThis as { __stashPickCancel?: () => void };
    if (g.__stashPickCancel) g.__stashPickCancel();
    else document.querySelector("stash-house-region")?.remove();
    const host = document.createElement("stash-house-region");
    host.style.cssText = "all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; display: block !important;";
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>:host{all:initial}.layer{position:fixed;inset:0;cursor:crosshair;background:rgba(0,0,0,.4)}.box{position:fixed;display:none;outline:1px solid #fff;box-shadow:0 0 0 9999px rgba(0,0,0,.4);background:transparent}.layer.dragging{background:transparent}.size{position:fixed;display:none;font:500 12px/1 ui-sans-serif,system-ui,sans-serif;color:#fff;background:rgba(0,0,0,.72);padding:4px 6px;border-radius:4px;pointer-events:none}.hint{position:fixed;top:16px;left:50%;transform:translateX(-50%);font:500 13px/1.2 ui-sans-serif,system-ui,sans-serif;color:#fff;background:rgba(0,0,0,.72);padding:8px 12px;border-radius:8px;pointer-events:none}</style><div class="layer"></div><div class="box"></div><div class="size"></div><div class="hint">Drag to capture a region. Esc cancels.</div>`;
    const layer = root.querySelector<HTMLElement>(".layer")!;
    const box = root.querySelector<HTMLElement>(".box")!;
    const size = root.querySelector<HTMLElement>(".size")!;
    let start: { x: number; y: number } | null = null;
    let rect = { x: 0, y: 0, w: 0, h: 0 };
    const done = (r: typeof rect | null) => {
      delete g.__stashPickCancel;
      removeEventListener("keydown", onKey, true);
      host.remove();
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
    layer.addEventListener("pointerup", (e) => { if (start && e.isTrusted) done(rect); });
    addEventListener("keydown", onKey, true);
    g.__stashPickCancel = () => done(null);
    document.documentElement.append(host);
  });
}

export function cancelPick(): boolean {
  const cancel = (globalThis as { __stashPickCancel?: () => void }).__stashPickCancel;
  if (cancel) cancel();
  else document.querySelector("stash-house-region")?.remove();
  return !!cancel;
}
