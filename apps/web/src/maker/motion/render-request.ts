const EVENT = "stash:motion-render-request";
const RESULT = "stash:motion-render-result";
export type MotionFreshness = "none" | "stale" | "current";
export const FRESHNESS_LABEL: Record<MotionFreshness, string> = { none: "No render yet", stale: "Render is out of date", current: "Render is current" };

const freshness = new Map<string, MotionFreshness>();
const subs = new Set<() => void>();
const listen = <T>(name: string, fn: (e: CustomEvent<T>) => void) => {
  const h = (e: Event) => fn(e as CustomEvent<T>);
  window.addEventListener(name, h);
  return () => window.removeEventListener(name, h);
};

export function requestMotionRender(frameId: string): boolean {
  const e = new CustomEvent(EVENT, { detail: { frameId }, cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
}
export const onMotionRenderRequest = (frameId: string, render: () => void) =>
  listen<{ frameId: string }>(EVENT, (e) => { if (e.detail?.frameId === frameId) { e.preventDefault(); render(); } });
export function setMotionFreshness(frameId: string, f: MotionFreshness | null): void {
  if ((freshness.get(frameId) ?? null) === f) return;
  f ? freshness.set(frameId, f) : freshness.delete(frameId);
  subs.forEach((s) => s());
}
export const getMotionFreshness = (frameId: string): MotionFreshness | null => freshness.get(frameId) ?? null;
export const onMotionFreshness = (cb: () => void): (() => void) => { subs.add(cb); return () => void subs.delete(cb); };
export const notifyMotionRender = (canvasId: string, makeId: string) => window.dispatchEvent(new CustomEvent(RESULT, { detail: { canvasId, makeId } }));
export const onMotionRenderResult = (canvasId: string, makeId: string, refresh: () => void) =>
  listen<{ canvasId?: string; makeId?: string }>(RESULT, (e) => { if (e.detail?.canvasId === canvasId && e.detail.makeId === makeId) refresh(); });
