/**
 * "Render again" from the Make actions (W3 k): Save to Made refuses a motion MP4 older than its frame, and the button
 * it offers asks the open motion panel of that frame to render. The panel owns the render (job state, progress bar),
 * so the request is an event, not a second render path.
 */
const EVENT = "stash:motion-render-request";

/** Asks the motion panel of `frameId` to render. True when a panel took the request. */
export function requestMotionRender(frameId: string): boolean {
  const e = new CustomEvent(EVENT, { detail: { frameId }, cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
}

/** The motion panel's side: calls `render` for requests addressed to `frameId`. Returns the unsubscribe function. */
export function onMotionRenderRequest(frameId: string, render: () => void): () => void {
  const listener = (e: Event) => {
    if ((e as CustomEvent<{ frameId: string }>).detail?.frameId !== frameId) return;
    e.preventDefault();
    render();
  };
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}

/**
 * 3z WARN 8: how the motion frame's newest MP4 stands against the frame now, published by the open motion panel so
 * Save to Made can say why it waits before the click. "stale" also covers an older MP4 with no fingerprint: it cannot
 * be shown current, and saving refuses it.
 */
export type MotionFreshness = "none" | "stale" | "current";
export const FRESHNESS_LABEL: Record<MotionFreshness, string> = { none: "No render yet", stale: "Render is out of date", current: "Render is current" };

const freshness = new Map<string, MotionFreshness>();
const subs = new Set<() => void>();

export function setMotionFreshness(frameId: string, f: MotionFreshness | null): void {
  if ((freshness.get(frameId) ?? null) === f) return;
  if (f) freshness.set(frameId, f);
  else freshness.delete(frameId);
  subs.forEach((s) => s());
}

export function getMotionFreshness(frameId: string): MotionFreshness | null {
  return freshness.get(frameId) ?? null;
}

export function onMotionFreshness(cb: () => void): () => void {
  subs.add(cb);
  return () => void subs.delete(cb);
}

// Only a live result invalidates the open panel. Replaying a conversation never starts a poll.
const RESULT = "stash:motion-render-result";
export function notifyMotionRender(canvasId: string, makeId: string) {
  window.dispatchEvent(new CustomEvent(RESULT, { detail: { canvasId, makeId } }));
}

export function onMotionRenderResult(canvasId: string, makeId: string, refresh: () => void) {
  const listener = (e: Event) => {
    const result = (e as CustomEvent).detail;
    if (result?.canvasId === canvasId && result.makeId === makeId) refresh();
  };
  window.addEventListener(RESULT, listener);
  return () => window.removeEventListener(RESULT, listener);
}
