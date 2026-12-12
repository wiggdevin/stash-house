"use client";
/**
 * "Pin to canvas" (slice 2A). The open canvas registers itself here; a generated panel in the chat calls
 * pinGeneratedPanel with its checked source. The panel is pinned beside the selected frame (bound to it) or at a free
 * spot near the view centre (bound to nothing), selected, and flies in from the chat on the file-in spring.
 */
import { findFreeCentre, findPlacement, getFrame, getLivePanel, LOCAL, listLivePanels, LIVE_PANEL_SIZE, pinLivePanel } from "@stash/doc";
import type * as Y from "yjs";
import { fileIn, type FileInResult } from "@/agent-ui/dock/fileIn";
import { VIEW_ON_CANVAS_EVENT } from "./view-event";
import { livePanelProgram, livePanelTitle } from "./program";
import { appLibraryId, flowMapSource, readFlowMap } from "@/genui/lib/app/source";
import { campaignLibraryId } from "@/genui/lib/campaign/source";
import { motionAuditionSource, motionLibraryId, readMotionAudition } from "@/genui/lib/motion/source";
import { pinCampaignBrief } from "@/maker/campaign/pin";
import { storyboardLibraryId } from "@/genui/lib/storyboard/source";
import { pinStoryboardPanel } from "@/maker/storyboard/pin";

export interface PinHost {
  doc: Y.Doc;
  /** The one frame the selection is in, or null. */
  frameId(): string | null;
  /** World point at the view centre. */
  viewCentre(): { x: number; y: number };
  select(ids: string[]): void;
  /** The panel's element once it is mounted (null while culled). */
  nodeEl(id: string): HTMLElement | null;
  /** Pan the view, if needed, so this world rect is on screen (a panel pinned off screen would be culled, unseen). */
  reveal(r: { left: number; top: number; right: number; bottom: number }): void;
  /** A phone viewport (<640px): pins are at most 360 wide and reveal at 100% zoom. */
  narrow?(): boolean;
  /** Phones: the widest pin whose box and resize handles fit right of the canvas's left rail. */
  phoneWidth?(): number;
}

/** A new pin's width on a phone: 360, or narrower so it fits beside the rail at 100% (review rail WARN 5). */
const phoneWidth = (h: PinHost): number => Math.min(LIVE_PANEL_SIZE.width, h.phoneWidth?.() ?? LIVE_PANEL_SIZE.width);

export interface PinPanelInput {
  libraryId: string;
  version: number;
  source: string;
}

export type PinResult = { ok: true; id: string; motion: Promise<FileInResult> } | { ok: false; reason: "no-canvas" | "unavailable" | "failed"; message: string };

let host: PinHost | null = null;
const listeners = new Set<() => void>();

/** CanvasHost calls this while a canvas is open; the returned function unregisters it. */
export function registerPinHost(h: PinHost): () => void {
  host = h;
  listeners.forEach((l) => l());
  return () => {
    if (host !== h) return;
    host = null;
    listeners.forEach((l) => l());
  };
}
export const pinHostReady = () => host !== null;

/** Calls `gone` once a pinned panel leaves the open canvas: undo, delete, or the canvas closes (review NIT 20). */
export function watchPinnedPanel(id: string, gone: () => void): () => void {
  const h = host;
  if (!h || !getLivePanel(h.doc, id)) {
    gone();
    return () => {};
  }
  const check = () => {
    if (host !== h || !getLivePanel(h.doc, id)) gone();
  };
  h.doc.on("update", check);
  listeners.add(check);
  return () => {
    h.doc.off("update", check);
    listeners.delete(check);
  };
}
/** Select a pinned panel and pan to it (3z NIT 17). False when the canvas or the panel is gone. */
export function viewPinnedPanel(id: string): boolean {
  const h = host;
  const p = h ? getLivePanel(h.doc, id) : null;
  if (!h || !p) return false;
  h.select([id]);
  h.reveal({ left: p.left - p.width / 2, top: p.top - p.height / 2, right: p.left + p.width / 2, bottom: p.top + p.height / 2 });
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(VIEW_ON_CANVAS_EVENT, { detail: { id } }));
  return true;
}
export function onPinHostChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * The frame a new pin binds to (slice 2x request 3): the frame the selection is in, else the frame a selected pinned
 * panel is bound to. Pinning selects the new panel, so without the second rule a second pin in a row bound to nothing.
 */
export function pinFrameFor(doc: Y.Doc, activeFrameId: string | null, selectedIds: readonly string[]): string | null {
  if (activeFrameId && getFrame(doc, activeFrameId)) return activeFrameId;
  for (const id of selectedIds) {
    for (const t of getLivePanel(doc, id)?.targetIds ?? []) if (getFrame(doc, t)) return t;
  }
  return null;
}

/** Gap between the target frame and the pinned panel, world units. */
export const PIN_GAP = 40;

/**
 * Pinned height per panel kind (root component), world units (review design/2y WARN 8): close to each panel's own
 * height at 360 wide, so short panels carry no dead space. Direction is taller and scrolls inside, with an edge fade.
 * Only new pins use these; a stored panel keeps its size.
 */
export const PINNED_HEIGHT: Readonly<Record<string, number>> = { Palette: 216, AdContactSheet: 240, ItemGrid: 304, Direction: 480, FlowMap: 280, MotionAudition: 300 };

/**
 * A FlowMap or MotionAudition binds the frames its source names, never the selection (W3 c, j): every named frame must
 * be on this canvas and of the right type. Returns the checked source, its targets and a name with no ids in it.
 */
export function namedFramePin(doc: Y.Doc, panel: PinPanelInput): { source: string; targetIds: string[]; name: string } | { error: string } | null {
  if (panel.libraryId === appLibraryId) {
    const p = readFlowMap(panel.source);
    if (!p) return { error: "This flow map cannot be pinned." };
    const bad = p.frameIds.findIndex((id) => getFrame(doc, id)?.makeType !== "app-screen");
    if (bad >= 0) return { error: `Screen ${bad + 1} of this flow is not on this canvas.` };
    return { source: flowMapSource(p), targetIds: p.frameIds, name: p.title };
  }
  if (panel.libraryId === motionLibraryId) {
    const p = readMotionAudition(panel.source);
    if (!p) return { error: "This motion panel cannot be pinned." };
    const f = getFrame(doc, p.frameId);
    if (f?.makeType !== "motion") return { error: "Its motion frame is not on this canvas." };
    return { source: motionAuditionSource(p), targetIds: [f.id], name: `Motion presets · ${f.name || "Motion"}` };
  }
  return null;
}

/** The size a new pin of this source gets: 360 wide, its kind's height (300 for any other kind). */
export function pinnedSize(source: string): { width: number; height: number } {
  const root = /^\s*root\s*=\s*([A-Za-z]+)\s*\(/m.exec(source)?.[1];
  return { width: LIVE_PANEL_SIZE.width, height: (root && PINNED_HEIGHT[root]) || LIVE_PANEL_SIZE.height };
}

/** Where a new panel goes: to the right of its frame, or the free spot nearest the view centre. */
export function pinSpot(
  doc: Y.Doc,
  frameId: string | null,
  near: { x: number; y: number },
  { width, height }: { width: number; height: number } = LIVE_PANEL_SIZE,
): { x: number; y: number } {
  const f = frameId ? getFrame(doc, frameId) : null;
  if (!f) return findFreeCentre(doc, { near, width, height });
  const tl = findPlacement(doc, { start: { x: f.left + f.width / 2 + PIN_GAP, y: f.top - f.height / 2 }, width, height, direction: "right" });
  return { x: tl.x + width / 2, y: tl.y + height / 2 };
}

/** Panels whose file-in has not started yet: they mount hidden, so the panel does not flash in place for a frame. */
const pendingFileIn = new Set<string>();
/** True once for a panel pinned a moment ago whose flight has not started; LivePanelNode hides it on mount. */
export const takePendingFileIn = (id: string) => pendingFileIn.delete(id);

const nextFrame = () => new Promise<void>((r) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => r()) : setTimeout(r, 16)));

/** Pin a generated panel to the open canvas. `fromEl` is the chat panel it flies out of. */
export function pinGeneratedPanel(panel: PinPanelInput, fromEl?: Element | null): PinResult {
  const h = host;
  if (!h) return { ok: false, reason: "no-canvas", message: "Open a canvas to pin this panel." };
  if (panel.libraryId === campaignLibraryId || panel.libraryId === storyboardLibraryId) {
    // A campaign brief binds the ad frames it names (not the selection) and sits beside them (slice 2C); a storyboard
    // panel binds the shots it names and sits under them, a beat sheet at the view centre (S1).
    const width = h.narrow?.() ? { width: phoneWidth(h) } : {};
    const r = panel.libraryId === campaignLibraryId ? pinCampaignBrief(h.doc, panel.source, width) : pinStoryboardPanel(h.doc, panel.source, { near: h.viewCentre(), ...width });
    if (!r.ok) return { ok: false, reason: "failed", message: r.message };
    h.select([r.id]);
    const p = getLivePanel(h.doc, r.id);
    if (p) h.reveal({ left: p.left - p.width / 2, top: p.top - p.height / 2, right: p.left + p.width / 2, bottom: p.top + p.height / 2 });
    return { ok: true, id: r.id, motion: Promise.resolve("none" as const) };
  }
  if (!livePanelProgram(panel)) return { ok: false, reason: "unavailable", message: "This panel cannot be pinned." };
  const named = namedFramePin(h.doc, panel);
  if (named && "error" in named) return { ok: false, reason: "failed", message: named.error };
  const frameId = named ? named.targetIds[0]! : h.frameId();
  const size = h.narrow?.() ? { ...pinnedSize(panel.source), width: phoneWidth(h) } : pinnedSize(panel.source);
  const at = pinSpot(h.doc, frameId, h.viewCentre(), size);
  const title = named?.name ?? livePanelTitle(panel);
  let id: string;
  try {
    id = pinLivePanel(
      h.doc,
      { ...panel, ...(named ? { source: named.source } : {}), targetIds: named ? named.targetIds : frameId ? [frameId] : [], x: at.x, y: at.y, ...size, name: (title ?? "Generated panel").slice(0, 120) },
      LOCAL,
    );
  } catch (e) {
    return { ok: false, reason: "failed", message: e instanceof Error ? e.message : "The panel could not be pinned." };
  }
  h.select([id]);
  const { width, height } = size;
  h.reveal({ left: at.x - width / 2, top: at.y - height / 2, right: at.x + width / 2, bottom: at.y + height / 2 });
  const from = fromEl?.getBoundingClientRect() ?? null;
  const content = fromEl?.cloneNode(true) as HTMLElement | undefined;
  content?.removeAttribute("data-testid");
  pendingFileIn.add(id);
  const motion = (async () => {
    // The node mounts on the next render; give it a few frames (it may also be culled, then nothing flies).
    try {
      for (let i = 0; i < 10; i++) {
        const el = h.nodeEl(id);
        if (el) return fileIn({ from, node: el, content, label: title ?? undefined });
        await nextFrame();
      }
      return "none" as const;
    } finally {
      pendingFileIn.delete(id);
    }
  })();
  return { ok: true, id, motion };
}

/** Count of pinned panels on the open canvas (QA). */
export const pinnedCount = () => (host ? listLivePanels(host.doc).length : 0);
