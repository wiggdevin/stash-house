"use client";
import { SitePreviewKeyMessageSchema, SitePreviewMessageSchema, type SitePreviewKeyMessage, type SitePreviewMessage } from "@stash/schema";
import { useSyncExternalStore } from "react";

export type ViewDevice = "desktop" | "tablet" | "phone";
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
const frameEl = (frameId: string) => document.querySelector<HTMLElement>(`[data-testid="maker-frame-${CSS.escape(frameId)}"]`);

export const sameTarget = (a: PreviewTarget, b: PreviewTarget) =>
  a.canvasId === b.canvasId && a.frameId === b.frameId && a.makeId === b.makeId && a.page === b.page && a.rev === b.rev && a.device === b.device;
export const getActivePreview = (): ActivePreview | null => active;
export const useActivePreview = (): ActivePreview | null => useSyncExternalStore(subscribe, getActivePreview, () => null);
export const isInteracting = (): boolean => active !== null;

export function enterInteract(target: PreviewTarget): ActivePreview {
  active = { ...target, gen: ++gen };
  activeEl = null;
  notify();
  return active;
}

export function registerActiveFrame(forGen: number, el: HTMLIFrameElement | null): void {
  if (!active || active.gen !== forGen) return;
  if (el) { activeEl = el; return; }
  if (!activeEl) return;
  activeEl = null;
  queueMicrotask(() => { if (active?.gen === forGen && !activeEl) exitInteract("frame"); });
}

export function exitInteract(focus: ExitFocus): void {
  const was = active, wasEl = activeEl;
  if (!was) return;
  active = null; activeEl = null; notify();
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
  const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}-${CSS.escape(was.frameId)}"]`);
  const toBar = () => (q("site-bar-interact") ?? q("site-bar-more") ?? frame).focus();
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(toBar); else toBar();
}

export function gatePreviewMessage(e: { source: unknown; data: unknown }, live: (frameId: string, device: ViewDevice) => PreviewTarget | null): GateResult | null {
  const a = active, win = activeEl?.contentWindow ?? null;
  if (!a || !win || e.source !== win) return null;
  const sel = SitePreviewMessageSchema.safeParse(e.data);
  const key = sel.success ? null : SitePreviewKeyMessageSchema.safeParse(e.data);
  if (!sel.success && !key?.success) return null;
  const now = live(a.frameId, a.device);
  if (!now || !sameTarget(now, a)) { exitInteract(now ? "frame" : "host"); return null; }
  return sel.success ? { kind: "select", active: a, msg: sel.data } : { kind: "key", active: a, key: key!.data!.key };
}

type View = PreviewTarget & { el: HTMLIFrameElement };
const views = new Map<string, View>();
export const registerView = (id: string, view: View | null): void => { if (view) views.set(id, view); else views.delete(id); };

export function postHighlights(sel: { makeId: string; page: string; rev: number; stashId: string } | null, only?: HTMLIFrameElement): void {
  for (const v of views.values()) {
    if (only && v.el !== only) continue;
    const match = sel && v.makeId === sel.makeId && v.page === sel.page && v.rev === sel.rev;
    v.el.contentWindow?.postMessage({ type: "stash-site-highlight", stashId: match ? sel.stashId : null }, "*");
  }
}

export function __resetInteract(): void { active = null; activeEl = null; views.clear(); notify(); }
