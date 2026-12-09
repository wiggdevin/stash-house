"use client";
/**
 * Interact and devices on the canvas (S2b), mounted once by the site overlay (never in Google mode, like the rest of
 * it). Two parts:
 * - InteractLayer: the one message listener for canvas previews (through the gate in interact.ts), every exit rule
 *   (Escape or a modifier wheel forwarded by the child, a press outside the active preview, a change of canvas
 *   selection, of the page shown or of the rev, Source view, culling, unmount and any canvas navigation) and the
 *   entries that are not on the bar (Enter on a selected built frame, a double click on the build or a device view).
 *   During Interact on an unlocked frame, the child's Cmd/Ctrl+Z steps the site back one version through the shared
 *   controller, as the panel does; on a locked frame it does nothing.
 * - FrameDevices: tablet and phone views of the frame's build, right of the frame in canvas space (decision 1). View
 *   state only: not in the document, the export or undo, not selectable; a press selects the owning frame.
 */
import type { FrameNode, NativeNode, SiteState } from "@stash/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { getFrame, isSitePageView } from "@stash/doc";
import type * as Y from "yjs";
import { showToast } from "@/library/Toast";
import { drawableState, owns, resolveFramePage, useSiteBinding, viewOwner } from "./binding";
import { siteController } from "./controller";
import { CanvasPreview } from "./CanvasPreview";
import { getDevicesFrame, getFrameBuiltView, getFramePage, useDevicesFrame, useFrameBuiltView, useFramePage } from "./frame-view";
import { enterInteract, exitInteract, gatePreviewMessage, getActivePreview, postHighlights, useActivePreview, type PreviewTarget, type ViewDevice } from "./interact";
import type { Box } from "./place";
import { setSiteSelection, useSiteSelectionEntry } from "./selection-store";
import { siteKey } from "./useSite";
import { stepBackTarget } from "./versions";

/** Canvas px between the frame and its tablet view, and between tablet and phone (decision 1). */
export const DEVICE_GAP = 48;
export const SIDE_DEVICES = [
  { id: "tablet", label: "Tablet", width: 820, height: 1180 },
  { id: "phone", label: "Phone", width: 390, height: 844 },
] as const;

const rectOf = (f: FrameNode): Box => ({ l: f.left - f.width / 2, t: f.top - f.height / 2, r: f.left + f.width / 2, b: f.top + f.height / 2 });
const overlaps = (a: Box, b: Box) => a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;

/** Where a view of a frame sits in canvas space: the frame itself, or tablet then phone to its right. */
export function viewRect(f: FrameNode, device: ViewDevice): Box {
  const r = rectOf(f);
  if (device === "desktop") return r;
  let l = r.r + DEVICE_GAP;
  for (const d of SIDE_DEVICES) {
    if (d.id === device) return { l, t: r.t, r: l + d.width, b: r.t + d.height };
    l += d.width + DEVICE_GAP;
  }
  return r;
}

type View = { left: number; top: number; right: number; bottom: number } | undefined;
type Live = { target: PreviewTarget; file: string; title: string } | { gone: true } | { culled: true } | null;

/**
 * What a frame's view shows now: its target, or why it shows nothing (gone: the frame is deleted or hidden; culled:
 * the view is outside the viewport; null: Source view, no build, devices off, or not this canvas's).
 */
export function liveView(input: {
  canvasId: string;
  frame: FrameNode | undefined;
  kids: number;
  builtView: boolean;
  state: SiteState | null;
  page: string;
  devicesFrame: string | null;
  view: View;
  device: ViewDevice;
  /** A page view's owner lookup (S3a-2a): the frame on this canvas with an id. */
  ownerOf: (frameId: string) => FrameNode | undefined;
}): Live {
  const { canvasId, frame, kids, builtView, state, page, devicesFrame, view, device, ownerOf } = input;
  if (!frame || frame.visible === false) return { gone: true };
  if (!frame.makeId || (kids > 0 && !builtView)) return null;
  if (device !== "desktop" && (devicesFrame !== frame.id || isSitePageView(frame))) return null;
  const resolved = state ? resolveFramePage(state, frame, canvasId, page, ownerOf) : null;
  if (!resolved || !("page" in resolved) || !state) return null;
  const shown = resolved.page;
  if (view && !overlaps(viewRect(frame, device), { l: view.left, t: view.top, r: view.right, b: view.bottom })) return { culled: true };
  return {
    target: { canvasId, frameId: frame.id, makeId: frame.makeId, page: shown.path, rev: state.rev, device },
    file: shown.file,
    title: shown.title || "Home",
  };
}

const NO_OWNER = (): FrameNode | undefined => undefined;

/** Entry used by the device labels and views (set by the mounted InteractLayer). */
const enterRef: { current: ((frameId: string, device: ViewDevice) => void) | null } = { current: null };
export const requestInteract = (frameId: string, device: ViewDevice) => enterRef.current?.(frameId, device);

const TEXT_ENTRY = "input, textarea, select, [contenteditable]:not([contenteditable=false])";

export function InteractLayer({
  canvasId,
  frames,
  childrenOf,
  selected,
  zoom,
  view,
  select,
  doc,
}: {
  canvasId: string;
  frames: readonly FrameNode[];
  childrenOf: ReadonlyMap<string, NativeNode[]>;
  selected: ReadonlySet<string>;
  zoom: number;
  view: View;
  select?: (ids: string[]) => void;
  /** The canvas document: Interact undo reads the live lock from it. */
  doc: Y.Doc;
}) {
  const qc = useQueryClient();
  const active = useActivePreview();
  const mine = active && active.canvasId === canvasId ? active : null;
  // Follow what the active view depends on, so a poll, a page pick or Source view re-runs the checks below.
  useSiteBinding(mine?.makeId ?? null);
  useFramePage(mine?.frameId ?? "");
  useFrameBuiltView(mine?.frameId ?? "");
  useDevicesFrame();
  const entry = useSiteSelectionEntry();

  const props = useRef({ canvasId, frames, childrenOf, selected, view, select, doc });
  props.current = { canvasId, frames, childrenOf, selected, view, select, doc };
  const live = useCallback(
    (frameId: string, device: ViewDevice): Live => {
      const p = props.current;
      const frame = p.frames.find((f) => f.id === frameId);
      return liveView({
        canvasId: p.canvasId,
        frame,
        kids: p.childrenOf.get(frameId)?.length ?? 0,
        builtView: getFrameBuiltView(frameId),
        // What the renderer may draw: a make that refused (gone) draws no iframe, so it has no live view either.
        state: frame?.makeId ? drawableState(qc, frame.makeId) : null,
        page: getFramePage(frameId),
        devicesFrame: getDevicesFrame(),
        view: p.view,
        device,
        ownerOf: (id) => p.frames.find((f) => f.id === id),
      });
    },
    [qc],
  );

  /** Enters Interact on a view of a frame; a frame that is not the only selection is selected first. */
  const pending = useRef<{ frameId: string; device: ViewDevice } | null>(null);
  const enter = useCallback(
    (frameId: string, device: ViewDevice) => {
      const p = props.current;
      if (p.selected.size !== 1 || !p.selected.has(frameId)) {
        pending.current = { frameId, device };
        p.select?.([frameId]);
        return;
      }
      const now = live(frameId, device);
      if (now && "target" in now) enterInteract(now.target);
    },
    [live],
  );
  useEffect(() => {
    const want = pending.current;
    if (!want || selected.size !== 1 || !selected.has(want.frameId)) return;
    pending.current = null;
    const now = live(want.frameId, want.device);
    if (now && "target" in now) enterInteract(now.target);
  }, [selected, live]);
  enterRef.current = enter;

  // The one listener for canvas previews.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const got = gatePreviewMessage(e, (frameId, device) => {
        const now = live(frameId, device);
        return now && "target" in now ? now.target : null;
      });
      if (!got) return;
      const a = got.active;
      if (got.kind === "select") {
        const m = got.msg;
        // Where the pick is counts only when the preview reported both parts (an older preview reports neither): the
        // pick still selects for chat and text edits, but no structure action reads a place it did not report.
        setSiteSelection({ makeId: a.makeId, rev: a.rev, page: a.page, stashId: m.stashId, tag: m.tag, text: m.text ?? "" }, { surface: "canvas", canvasId: a.canvasId, frameId: a.frameId }, m.section !== undefined && m.shared !== undefined ? { section: m.section, shared: m.shared } : undefined);
        return;
      }
      if (got.key === "Escape" || got.key === "zoom-exit") return exitInteract("frame");
      // undo: the site steps back one version on an unlocked frame; a locked frame takes no change. From a page view
      // the lock that counts is the site owner frame's (S3a-2a decision 15); no verified owner, no change.
      // Read the frames live from the document, not from the last render: a peer may have locked one since.
      const doc = props.current.doc;
      const read = (id: string) => getFrame(doc, id) ?? undefined;
      const shown = read(a.frameId);
      const state = qc.getQueryData<SiteState>(siteKey(a.makeId));
      // The live frame must still carry the active make; an ordinary frame counts only as the make's recorded owner.
      const bound = shown && state && shown.makeId === a.makeId ? shown : null;
      const frame = !bound || !state ? null : isSitePageView(bound) ? viewOwner(state, bound, a.canvasId, read) : owns(state, a.makeId, a.canvasId, bound.id) ? bound : null;
      const back = state ? stepBackTarget(state) : null;
      if (back === null) return;
      if (!frame) return showToast({ message: "Site owner unavailable. Nothing was undone." });
      if (frame.locked) return showToast({ message: "The site's frame is locked. Nothing was undone." });
      void siteController(qc).run(a.makeId, { kind: "restore", restoreRev: back });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [live, qc]);

  // Highlights follow the one selection: on views of its make, page and rev only.
  useEffect(() => postHighlights(entry?.selection ?? null), [entry]);
  // A pick in the site panel is a press outside the active view. Chrome can leave focus in the active view when the
  // press lands in the panel's preview, so the pick itself ends Interact.
  useEffect(() => {
    if (entry?.owner.surface === "panel" && getActivePreview()?.canvasId === canvasId) exitInteract("keep");
  }, [entry, canvasId]);

  // Every render: the active view must still be what its frame shows, the frame the only selection.
  useEffect(() => {
    if (!mine) return;
    const now = live(mine.frameId, mine.device);
    if (!now || "gone" in now || "culled" in now) return exitInteract(now ? "host" : "frame");
    const t = now.target;
    if (t.makeId !== mine.makeId || t.page !== mine.page || t.rev !== mine.rev) return exitInteract("frame");
    if (selected.size !== 1 || !selected.has(mine.frameId)) exitInteract("keep");
  });

  // Any canvas navigation (pan, zoom, fit, resize) ends it.
  const navKey = `${zoom}|${view?.left}|${view?.top}|${view?.right}|${view?.bottom}`;
  const lastNav = useRef(navKey);
  useEffect(() => {
    if (lastNav.current === navKey) return;
    lastNav.current = navKey;
    if (getActivePreview()?.canvasId === canvasId) exitInteract("frame");
  }, [navKey, canvasId]);

  // A press outside the active preview. Presses inside it mostly never reach this page, but a touch the browser does
  // not route into the frame's document arrives here aimed at the active iframe itself: that is not outside. Only the
  // controls that make the Interact change themselves (Interact, Exit, the device labels) are exempt; any other bar
  // button ends it like any other press. A press in the chat or another text field keeps its focus.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const a = getActivePreview();
      if (!a || a.canvasId !== canvasId) return;
      const t = e.target instanceof Element ? e.target : null;
      if (t?.matches("iframe[data-interact]")) return;
      if (t?.closest("[data-site-interact-control]")) return;
      exitInteract(t && (t.closest(TEXT_ENTRY) || t.closest('[data-testid="agent-dock"], [data-hotkey-boundary]')) ? "keep" : "frame");
    };
    // A press inside another frame document (the site panel's preview) never reaches this page; what this page sees is
    // focus leaving the active view (to that iframe, or to the field the panel opens for the pick). Focus anywhere but
    // the active view or a control that makes the Interact change itself ends Interact, and stays where it went.
    let check = 0;
    const onFocusMove = () => {
      clearTimeout(check);
      check = window.setTimeout(() => {
        const a = getActivePreview();
        const at = document.activeElement;
        if (a?.canvasId !== canvasId || !at || at === document.body) return;
        if (at.matches("iframe[data-interact]") || at.closest("[data-site-interact-control]")) return;
        exitInteract("keep");
      }, 0);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("focusin", onFocusMove, true);
    window.addEventListener("blur", onFocusMove);
    return () => {
      clearTimeout(check);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("focusin", onFocusMove, true);
      window.removeEventListener("blur", onFocusMove);
    };
  }, [canvasId]);

  // Enter on a selected built frame, and a double click on its build.
  useEffect(() => {
    const frameOf = (t: EventTarget | null): string | null => {
      const el = t instanceof Element ? t.closest<HTMLElement>('[data-testid^="maker-frame-"][role="group"]') : null;
      return el?.dataset.testid?.slice("maker-frame-".length) ?? null;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented) return;
      const id = frameOf(e.target);
      const p = props.current;
      if (!id || (e.target as HTMLElement).dataset.testid !== `maker-frame-${id}` || p.selected.size !== 1 || !p.selected.has(id)) return;
      const now = live(id, "desktop");
      if (!now || !("target" in now)) return;
      e.preventDefault();
      e.stopPropagation();
      enterInteract(now.target);
    };
    const onDbl = (e: MouseEvent) => {
      const id = frameOf(e.target);
      if (!id || (e.target instanceof Element && e.target.closest("[data-hotkey-boundary]"))) return;
      const now = live(id, "desktop");
      if (now && "target" in now) enter(id, "desktop");
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("dblclick", onDbl);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("dblclick", onDbl);
    };
  }, [live, enter]);

  // Unmount (the canvas page closes): nothing on this canvas stays active.
  useEffect(
    () => () => {
      if (getActivePreview()?.canvasId === canvasId) exitInteract("keep");
    },
    [canvasId],
  );

  return null;
}

export function FrameDevices({
  canvasId,
  frame,
  kids,
  zoom,
  view,
  select,
}: {
  canvasId: string;
  frame: FrameNode;
  kids: number;
  zoom: number;
  view: View;
  select?: (ids: string[]) => void;
}) {
  const px = 1 / Math.max(zoom, 0.01);
  const binding = useSiteBinding(frame.makeId);
  const builtView = useFrameBuiltView(frame.id);
  const page = useFramePage(frame.id);
  const devicesFrame = useDevicesFrame();
  const active = useActivePreview();
  return (
    <>
      {SIDE_DEVICES.map((d) => {
        const now = liveView({ canvasId, frame, kids, builtView, state: binding.gone ? null : binding.data, page, devicesFrame, view, device: d.id, ownerOf: NO_OWNER });
        if (!now || !("target" in now)) return null;
        const r = viewRect(frame, d.id);
        const on = active?.canvasId === canvasId && active.frameId === frame.id && active.device === d.id;
        return (
          <div key={d.id} className="absolute" style={{ left: r.l, top: r.t, width: d.width, height: d.height }} data-testid={`site-device-view-${d.id}-${frame.id}`}>
            <button
              type="button"
              className={cn(
                "pointer-events-auto absolute bottom-full left-0 mb-1.5 w-max origin-bottom-left rounded-full text-[11px] leading-none whitespace-nowrap transition-colors duration-over hover:text-white focus-visible:ring-2 focus-visible:ring-[#fdfdfd]/60 focus-visible:outline-none pointer-coarse:py-2",
                on ? "text-white" : "text-muted-foreground",
              )}
              style={{ transform: `scale(${px})` }}
              aria-label={on ? `${d.label} ${d.width}, interacting` : `Interact with the ${d.label.toLowerCase()} view, ${d.width} wide`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => (on ? exitInteract("frame") : requestInteract(frame.id, d.id))}
              data-site-interact-control=""
              data-testid={`site-device-label-${d.id}-${frame.id}`}
            >
              <span className="font-medium">{d.label}</span>
              <span className="ml-1.5 tabular-nums opacity-70">{d.width}</span>
              {on ? <span className="ml-1.5">· Interacting</span> : null}
            </button>
            <div
              className="pointer-events-auto absolute inset-0 overflow-hidden bg-white"
              style={{ boxShadow: on ? `0 0 0 ${2 * px}px rgb(var(--brand))` : "0 0 0 1px rgb(var(--gray-800) / 0.6)" }}
              onPointerDown={(e) => {
                // A device view is not a canvas object: a press selects the frame it belongs to.
                if (e.button !== 0 && e.pointerType === "mouse") return;
                e.stopPropagation();
                select?.([frame.id]);
              }}
              onDoubleClick={() => requestInteract(frame.id, d.id)}
            >
              <CanvasPreview target={now.target} file={now.file} title={`${d.label} preview: ${now.title}`} width={d.width} height={d.height} testid={`site-device-preview-${d.id}-${frame.id}`} />
            </div>
          </div>
        );
      })}
    </>
  );
}
