"use client";
import { findFreeCentre, findPlacement, getFrame, getLivePanel, LOCAL, LIVE_PANEL_SIZE, pinLivePanel, pinWidgetPanel } from "@stash/doc";
import type * as Y from "yjs";
import { fileIn, type FileInResult } from "@/agent-ui/dock/fileIn";
import { appLibraryId, flowMapSource, readFlowMap } from "@/genui/lib/app/source";
import { campaignLibraryId } from "@/genui/lib/campaign/source";
import { motionAuditionSource, motionLibraryId, readMotionAudition } from "@/genui/lib/motion/source";
import { storyboardLibraryId } from "@/genui/lib/storyboard/source";
import { pinCampaignBrief } from "@/maker/campaign/pin";
import { pinStoryboardPanel } from "@/maker/storyboard/pin";
import { livePanelProgram, livePanelTitle } from "./program";
import { VIEW_ON_CANVAS_EVENT } from "./view-event";

export interface PinHost {
  doc: Y.Doc; frameId(): string | null; viewCentre(): { x: number; y: number }; select(ids: string[]): void;
  nodeEl(id: string): HTMLElement | null; reveal(r: { left: number; top: number; right: number; bottom: number }): void;
  narrow?(): boolean; phoneWidth?(): number;
}
export interface PinPanelInput { libraryId: string; version: number; source: string; artifactId?: string; title?: string; props?: Record<string, unknown>; }
type PinResult = { ok: true; id: string; motion: Promise<FileInResult> } | { ok: false; reason: "no-canvas" | "unavailable" | "failed"; message: string };

const phoneWidth = (h: PinHost) => Math.min(LIVE_PANEL_SIZE.width, h.phoneWidth?.() ?? LIVE_PANEL_SIZE.width);
const rectOf = (p: { left: number; top: number; width: number; height: number }) => ({ left: p.left - p.width / 2, top: p.top - p.height / 2, right: p.left + p.width / 2, bottom: p.top + p.height / 2 });
let host: PinHost | null = null;
const listeners = new Set<() => void>();

export function registerPinHost(h: PinHost): () => void {
  host = h;
  listeners.forEach((l) => l());
  return () => { if (host === h) { host = null; listeners.forEach((l) => l()); } };
}
export const pinHostReady = () => host !== null;
export const onPinHostChange = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

export function watchPinnedPanel(id: string, gone: () => void): () => void {
  const h = host;
  if (!h || !getLivePanel(h.doc, id)) { gone(); return () => {}; }
  const check = () => { if (host !== h || !getLivePanel(h.doc, id)) gone(); };
  h.doc.on("update", check);
  listeners.add(check);
  return () => { h.doc.off("update", check); listeners.delete(check); };
}

export function viewPinnedPanel(id: string): boolean {
  const h = host, p = h ? getLivePanel(h.doc, id) : null;
  if (!h || !p) return false;
  h.select([id]);
  h.reveal(rectOf(p));
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(VIEW_ON_CANVAS_EVENT, { detail: { id } }));
  return true;
}

export function pinFrameFor(doc: Y.Doc, activeFrameId: string | null, selectedIds: readonly string[]): string | null {
  if (activeFrameId && getFrame(doc, activeFrameId)) return activeFrameId;
  for (const id of selectedIds) for (const t of getLivePanel(doc, id)?.targetIds ?? []) if (getFrame(doc, t)) return t;
  return null;
}

export const PINNED_HEIGHT: Readonly<Record<string, number>> = { Palette: 216, AdContactSheet: 240, ItemGrid: 304, Direction: 480, FlowMap: 280, MotionAudition: 300 };

export function namedFramePin(doc: Y.Doc, panel: PinPanelInput): { source: string; targetIds: string[]; name: string } | { error: string } | null {
  if (panel.libraryId === appLibraryId) {
    const p = readFlowMap(panel.source);
    if (!p) return { error: "This flow map cannot be pinned." };
    const bad = p.frameIds.findIndex((id) => getFrame(doc, id)?.makeType !== "app-screen");
    return bad >= 0 ? { error: `Screen ${bad + 1} of this flow is not on this canvas.` } : { source: flowMapSource(p), targetIds: p.frameIds, name: p.title };
  }
  if (panel.libraryId === motionLibraryId) {
    const p = readMotionAudition(panel.source);
    if (!p) return { error: "This motion panel cannot be pinned." };
    const f = getFrame(doc, p.frameId);
    return f?.makeType !== "motion" ? { error: "Its motion frame is not on this canvas." } : { source: motionAuditionSource(p), targetIds: [f.id], name: `Motion presets · ${f.name || "Motion"}` };
  }
  return null;
}

export function pinnedSize(source: string): { width: number; height: number } {
  const root = /^\s*root\s*=\s*([A-Za-z]+)\s*\(/m.exec(source)?.[1];
  return { width: LIVE_PANEL_SIZE.width, height: (root && PINNED_HEIGHT[root]) || LIVE_PANEL_SIZE.height };
}

function pinSpot(doc: Y.Doc, frameId: string | null, near: { x: number; y: number }, { width, height }: { width: number; height: number } = LIVE_PANEL_SIZE) {
  const f = frameId ? getFrame(doc, frameId) : null;
  if (!f) return findFreeCentre(doc, { near, width, height });
  const tl = findPlacement(doc, { start: { x: f.left + f.width / 2 + 40, y: f.top - f.height / 2 }, width, height, direction: "right" });
  return { x: tl.x + width / 2, y: tl.y + height / 2 };
}

const pendingFileIn = new Set<string>();
export const takePendingFileIn = (id: string) => pendingFileIn.delete(id);
const nextFrame = () => new Promise<void>((r) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => r()) : setTimeout(r, 16)));

export function pinGeneratedPanel(panel: PinPanelInput, fromEl?: Element | null): PinResult {
  const h = host;
  if (!h) return { ok: false, reason: "no-canvas", message: "Open a canvas to pin this panel." };
  if (panel.libraryId === campaignLibraryId || panel.libraryId === storyboardLibraryId) {
    const width = h.narrow?.() ? { width: phoneWidth(h) } : {};
    const r = panel.libraryId === campaignLibraryId ? pinCampaignBrief(h.doc, panel.source, width) : pinStoryboardPanel(h.doc, panel.source, { near: h.viewCentre(), ...width });
    if (!r.ok) return { ok: false, reason: "failed", message: r.message };
    h.select([r.id]);
    const p = getLivePanel(h.doc, r.id);
    if (p) h.reveal(rectOf(p));
    return { ok: true, id: r.id, motion: Promise.resolve("none" as const) };
  }
  if (panel.artifactId) {
    const size = { width: h.narrow?.() ? phoneWidth(h) : 420, height: 360 };
    const at = pinSpot(h.doc, h.frameId(), h.viewCentre(), size);
    let id: string;
    try {
      id = pinWidgetPanel(h.doc, { title: (panel.title ?? "Interactive widget").slice(0, 200), artifactId: panel.artifactId, props: panel.props, x: at.x, y: at.y, ...size }, LOCAL);
    } catch (e) {
      return { ok: false, reason: "failed", message: e instanceof Error ? e.message : "The widget could not be pinned." };
    }
    h.select([id]);
    h.reveal(rectOf({ left: at.x, top: at.y, ...size }));
    return { ok: true, id, motion: Promise.resolve("none" as const) };
  }
  if (!livePanelProgram(panel)) return { ok: false, reason: "unavailable", message: "This panel cannot be pinned." };
  const named = namedFramePin(h.doc, panel);
  if (named && "error" in named) return { ok: false, reason: "failed", message: named.error };
  const frameId = named ? named.targetIds[0]! : h.frameId();
  const size = h.narrow?.() ? { ...pinnedSize(panel.source), width: phoneWidth(h) } : pinnedSize(panel.source);
  const at = pinSpot(h.doc, frameId, h.viewCentre(), size), title = named?.name ?? livePanelTitle(panel);
  let id: string;
  try {
    id = pinLivePanel(h.doc, { ...panel, ...(named ? { source: named.source } : {}), targetIds: named ? named.targetIds : frameId ? [frameId] : [], x: at.x, y: at.y, ...size, name: (title ?? "Generated panel").slice(0, 120) }, LOCAL);
  } catch (e) {
    return { ok: false, reason: "failed", message: e instanceof Error ? e.message : "The panel could not be pinned." };
  }
  h.select([id]);
  h.reveal(rectOf({ left: at.x, top: at.y, ...size }));
  const from = fromEl?.getBoundingClientRect() ?? null, content = fromEl?.cloneNode(true) as HTMLElement | undefined;
  content?.removeAttribute("data-testid");
  pendingFileIn.add(id);
  const motion = (async () => {
    try {
      for (let i = 0; i < 10; i++) {
        const el = h.nodeEl(id);
        if (el) return fileIn({ from, node: el, content, label: title ?? undefined });
        await nextFrame();
      }
      return "none" as const;
    } finally { pendingFileIn.delete(id); }
  })();
  return { ok: true, id, motion };
}
