"use client";
/**
 * Interact on the canvas (S2b, brief decisions 4, 6 and 10): at most one canvas preview takes input, on the whole
 * page. Every other preview is passive (no pointer, no tab stop, inert, no accepted message).
 * - `enterInteract` opens a new generation; the active view mounts a fresh iframe keyed by make, page, rev and that
 *   generation and registers it with `registerActiveFrame`. A window can survive a navigation, so a new generation is
 *   always a new element.
 * - `gatePreviewMessage` is the one gate for canvas previews: a message counts only when its source is the registered
 *   active iframe's window, the schema accepts it, and the registration still matches the frame's live canvas, frame,
 *   make, page, rev and view. Anything else (before registration, from a passive or older iframe, after exit) is
 *   dropped. The panel's DeviceFrames keeps its own listener for its own iframes, so a message is never taken twice.
 * - `exitInteract` ends it and puts focus back: on the frame, on the bar's Interact button (the compact bar's Site
 *   button), on the canvas host (the frame is culled or gone), or nowhere (a press in the chat composer keeps its
 *   focus). "keep" keeps focus only where it is not lost: focus still in the active iframe (now inert) or on the page
 *   body goes to the frame, else the canvas host.
 * Canvas views of a site also register here (`registerView`) so a highlight reaches only the views that show the
 * selection's make, page and rev.
 */
import { SitePreviewKeyMessageSchema, SitePreviewMessageSchema, type SitePreviewKeyMessage, type SitePreviewMessage } from "@stash/schema";
import { useSyncExternalStore } from "react";

export type ViewDevice = "desktop" | "tablet" | "phone";
/** What a canvas preview shows: which canvas and frame, which make, page and rev, at which width. */
export type PreviewTarget = { canvasId: string; frameId: string; makeId: string; page: string; rev: number; device: ViewDevice };
export type ActivePreview = PreviewTarget & { gen: number };
export type ExitFocus = "frame" | "bar" | "host" | "keep";
export type GateResult = { kind: "select"; active: ActivePreview; msg: SitePreviewMessage } | { kind: "key"; active: ActivePreview; key: SitePreviewKeyMessage["key"] };

let active: ActivePreview | null = null;
let activeEl: HTMLIFrameElement | null = null;
let gen = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

export const sameTarget = (a: PreviewTarget, b: PreviewTarget) =>
  a.canvasId === b.canvasId && a.frameId === b.frameId && a.makeId === b.makeId && a.page === b.page && a.rev === b.rev && a.device === b.device;

export function getActivePreview(): ActivePreview | null {
  return active;
}

export function useActivePreview(): ActivePreview | null {
  return useSyncExternalStore(subscribe, getActivePreview, () => null);
}

/** True while a canvas preview takes input: canvas undo and keys stay off. */
export function isInteracting(): boolean {
  return active !== null;
}

/** Makes this view the one interactive preview (any other one ends) under a new generation. */
export function enterInteract(target: PreviewTarget): ActivePreview {
  active = { ...target, gen: ++gen };
  activeEl = null;
  notify();
  return active;
}

/**
 * The active view's iframe element (null on unmount). Only the current generation can register. When the registered
 * iframe unmounts and no element of the same generation takes its place in the same task (React may detach and
 * attach a ref again), that generation ends: nothing is left active with no iframe to take input.
 */
export function registerActiveFrame(forGen: number, el: HTMLIFrameElement | null): void {
  if (!active || active.gen !== forGen) return;
  if (el) {
    activeEl = el;
    return;
  }
  if (!activeEl) return;
  activeEl = null;
  queueMicrotask(() => {
    if (active?.gen === forGen && !activeEl) exitInteract("frame");
  });
}

const frameEl = (frameId: string) => document.querySelector<HTMLElement>(`[data-testid="maker-frame-${CSS.escape(frameId)}"]`);

/** Ends Interact (no-op when nothing is active) and puts focus where `focus` says. */
export function exitInteract(focus: ExitFocus): void {
  const was = active;
  if (!was) return;
  const wasEl = activeEl;
  active = null;
  activeEl = null;
  notify();
  if (typeof document === "undefined") return;
  if (focus === "keep") {
    const at = document.activeElement;
    if (at && at !== document.body && at !== wasEl && at.isConnected) return;
    focus = "frame";
  }
  const host = () => document.querySelector<HTMLElement>('[data-testid="canvas-host"]');
  if (focus === "host") return void host()?.focus();
  const frame = frameEl(was.frameId);
  if (!frame) return void host()?.focus();
  if (focus === "frame") return void frame.focus();
  // The bar's Interact button takes Exit's place on the next render; on the compact bar it sits in the closed menu, so
  // the Site button that opens the menu takes the focus.
  const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}-${CSS.escape(was.frameId)}"]`);
  const toBar = () => (q("site-bar-interact") ?? q("site-bar-more") ?? frame).focus();
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(toBar);
  else toBar();
}

/**
 * The gate (brief decision 10). `live` answers what the frame shows now for a view (null: the frame is gone, hidden,
 * culled or shows no build). A message that passes the source and schema checks but no longer matches the live view
 * ends Interact and is dropped.
 */
export function gatePreviewMessage(e: { source: unknown; data: unknown }, live: (frameId: string, device: ViewDevice) => PreviewTarget | null): GateResult | null {
  const a = active;
  const win = activeEl?.contentWindow ?? null;
  if (!a || !win || e.source !== win) return null;
  const sel = SitePreviewMessageSchema.safeParse(e.data);
  const key = sel.success ? null : SitePreviewKeyMessageSchema.safeParse(e.data);
  if (!sel.success && !key?.success) return null;
  const now = live(a.frameId, a.device);
  if (!now || !sameTarget(now, a)) {
    exitInteract(now ? "frame" : "host");
    return null;
  }
  if (sel.success) return { kind: "select", active: a, msg: sel.data };
  return { kind: "key", active: a, key: key!.data!.key };
}

/** Canvas views of a site (passive and active) by a key unique per mounted iframe, for highlights. */
type View = PreviewTarget & { el: HTMLIFrameElement };
const views = new Map<string, View>();

export function registerView(id: string, view: View | null): void {
  if (view) views.set(id, view);
  else views.delete(id);
}

/** Posts the highlight to every canvas view: the element for views of the same make, page and rev, none elsewhere. */
export function postHighlights(sel: { makeId: string; page: string; rev: number; stashId: string } | null, only?: HTMLIFrameElement): void {
  for (const v of views.values()) {
    if (only && v.el !== only) continue;
    const match = sel && v.makeId === sel.makeId && v.page === sel.page && v.rev === sel.rev;
    v.el.contentWindow?.postMessage({ type: "stash-site-highlight", stashId: match ? sel.stashId : null }, "*");
  }
}

export function __resetInteract(): void {
  active = null;
  activeEl = null;
  views.clear();
  notify();
}
