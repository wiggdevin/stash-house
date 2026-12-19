const EVENT = "stash:motion-render-request";
const RESULT = "stash:motion-render-result";
export type MotionFreshness = "none" | "stale" | "current";
export const FRESHNESS_LABEL: Record<MotionFreshness, string> = { none: "No render yet", stale: "Render is out of date", current: "Render is current" };

const freshness = new Map<string, MotionFreshness>();
const subs = new Set<() => void>();

export function requestMotionRender(frameId: string): boolean {
  const e = new CustomEvent(EVENT, { detail: { frameId }, cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
}
export function onMotionRenderRequest(frameId: string, render: () => void): () => void {
  const fn = (e: Event) => { if ((e as CustomEvent<{ frameId: string }>).detail?.frameId === frameId) { e.preventDefault(); render(); } };
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
}
export function setMotionFreshness(frameId: string, f: MotionFreshness | null): void {
  if ((freshness.get(frameId) ?? null) === f) return;
  f ? freshness.set(frameId, f) : freshness.delete(frameId);
  subs.forEach((s) => s());
}
export const getMotionFreshness = (frameId: string): MotionFreshness | null => freshness.get(frameId) ?? null;
export const onMotionFreshness = (cb: () => void): (() => void) => { subs.add(cb); return () => void subs.delete(cb); };
export const notifyMotionRender = (canvasId: string, makeId: string) => window.dispatchEvent(new CustomEvent(RESULT, { detail: { canvasId, makeId } }));
export function onMotionRenderResult(canvasId: string, makeId: string, refresh: () => void) {
  const fn = (e: Event) => { const r = (e as CustomEvent).detail; if (r?.canvasId === canvasId && r.makeId === makeId) refresh(); };
  window.addEventListener(RESULT, fn);
  return () => window.removeEventListener(RESULT, fn);
}
