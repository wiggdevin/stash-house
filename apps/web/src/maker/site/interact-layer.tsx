"use client";
import { getFrame, isSitePageView } from "@stash/doc";
import type { FrameNode, NativeNode, SiteState } from "@stash/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import type * as Y from "yjs";
import { ScopedIframe } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { showToast } from "@/library/Toast";
import { Button } from "@/ui";
import { drawableState, owns, resolveFramePage, useSiteBinding, viewOwner } from "./binding";
import { previewUrl } from "./client";
import { siteController } from "./controller";
import { getDevicesFrame, getFrameBuiltView, getFramePage, useDevicesFrame, useFrameBuiltView, useFramePage } from "./frame-view";
import { enterInteract, exitInteract, gatePreviewMessage, getActivePreview, postHighlights, registerActiveFrame, registerView, sameTarget, useActivePreview, type PreviewTarget, type ViewDevice } from "./interact";
import { overlaps, rectOf, type Box } from "./place";
import { getSiteSelection, setSiteSelection, useSiteSelectionEntry } from "./selection-store";
import { siteKey } from "./useSite";
import { stepBackTarget } from "./versions";

const focusFrame = (el: HTMLIFrameElement) => { if (document.activeElement === el) el.blur(); el.focus(); el.contentWindow?.focus(); };
export function CanvasPreview({ target, file, title, width, height, testid }: { target: PreviewTarget; file: string; title: string; width: number; height: number; testid: string }) {
  const active = useActivePreview(), on = !!active && sameTarget(active, target), gen = on ? active.gen : 0;
  const { canvasId, frameId, makeId, page, rev, device } = target, viewId = `${frameId}:${device}`;
  const ref = useCallback((el: HTMLIFrameElement | null) => {
    registerView(viewId, el ? { canvasId, frameId, makeId, page, rev, device, el } : null);
    if (on) { registerActiveFrame(gen, el); if (el) focusFrame(el); }
  }, [viewId, canvasId, frameId, makeId, page, rev, device, on, gen]);
  return (
    <ScopedIframe key={`${makeId}:${page}:${rev}:${gen}`} ref={ref} data-testid={testid} data-interact={on || undefined} src={previewUrl(makeId, rev, file)} title={on ? `${title}, interacting. Escape to leave.` : title} sandbox="allow-scripts" referrerPolicy="no-referrer" tabIndex={on ? 0 : -1} inert={!on} aria-hidden={on ? undefined : "true"} onLoad={(e) => { const el = e.currentTarget; postHighlights(getSiteSelection(), el); if (on && getActivePreview()?.gen === gen && document.activeElement === el) focusFrame(el); }} className="absolute top-0 left-0 block border-0" style={{ width, height, pointerEvents: on ? "auto" : "none" }} />
  );
}

const DEVICE_GAP = 48, SIDE_DEVICES = [{ id: "tablet", label: "Tablet", width: 820, height: 1180 }, { id: "phone", label: "Phone", width: 390, height: 844 }] as const;
const NO_OWNER = (): FrameNode | undefined => undefined;
const enterRef: { current: ((frameId: string, device: ViewDevice) => void) | null } = { current: null };
const requestInteract = (frameId: string, device: ViewDevice) => enterRef.current?.(frameId, device);
const TEXT_ENTRY = "input, textarea, select, [contenteditable]:not([contenteditable=false])";
type View = { left: number; top: number; right: number; bottom: number } | undefined;
type Live = { target: PreviewTarget; file: string; title: string } | { gone: true } | { culled: true } | null;

function viewRect(f: FrameNode, device: ViewDevice): Box {
  const r = rectOf(f);
  if (device === "desktop") return r;
  let l = r.r + DEVICE_GAP;
  for (const d of SIDE_DEVICES) { if (d.id === device) return { l, t: r.t, r: l + d.width, b: r.t + d.height }; l += d.width + DEVICE_GAP; }
  return r;
}

export function liveView({ canvasId, frame, kids, builtView, state, page, devicesFrame, view, device, ownerOf }: {
  canvasId: string; frame: FrameNode | undefined; kids: number; builtView: boolean; state: SiteState | null;
  page: string; devicesFrame: string | null; view: View; device: ViewDevice; ownerOf: (frameId: string) => FrameNode | undefined;
}): Live {
  if (!frame || frame.visible === false) return { gone: true };
  if (!frame.makeId || (kids > 0 && !builtView)) return null;
  if (device !== "desktop" && (devicesFrame !== frame.id || isSitePageView(frame))) return null;
  const resolved = state ? resolveFramePage(state, frame, canvasId, page, ownerOf) : null;
  if (!resolved || !("page" in resolved) || !state) return null;
  const shown = resolved.page;
  if (view && !overlaps(viewRect(frame, device), { l: view.left, t: view.top, r: view.right, b: view.bottom })) return { culled: true };
  return { target: { canvasId, frameId: frame.id, makeId: frame.makeId, page: shown.path, rev: state.rev, device }, file: shown.file, title: shown.title || "Home" };
}

export function InteractLayer({ canvasId, frames, childrenOf, selected, zoom, view, select, doc }: {
  canvasId: string; frames: readonly FrameNode[]; childrenOf: ReadonlyMap<string, NativeNode[]>;
  selected: ReadonlySet<string>; zoom: number; view: View; select?: (ids: string[]) => void; doc: Y.Doc;
}) {
  const qc = useQueryClient(), active = useActivePreview(), mine = active?.canvasId === canvasId ? active : null;
  useSiteBinding(mine?.makeId ?? null); useFramePage(mine?.frameId ?? ""); useFrameBuiltView(mine?.frameId ?? ""); useDevicesFrame();
  const entry = useSiteSelectionEntry();
  const props = useRef({ canvasId, frames, childrenOf, selected, view, select, doc });
  props.current = { canvasId, frames, childrenOf, selected, view, select, doc };

  const live = useCallback((frameId: string, device: ViewDevice): Live => {
    const p = props.current, frame = p.frames.find((f) => f.id === frameId);
    return liveView({
      canvasId: p.canvasId, frame, kids: p.childrenOf.get(frameId)?.length ?? 0, builtView: getFrameBuiltView(frameId),
      state: frame?.makeId ? drawableState(qc, frame.makeId) : null, page: getFramePage(frameId),
      devicesFrame: getDevicesFrame(), view: p.view, device, ownerOf: (id) => p.frames.find((f) => f.id === id),
    });
  }, [qc]);

  const pending = useRef<{ frameId: string; device: ViewDevice } | null>(null);
  const enter = useCallback((frameId: string, device: ViewDevice) => {
    const p = props.current;
    if (p.selected.size !== 1 || !p.selected.has(frameId)) { pending.current = { frameId, device }; p.select?.([frameId]); return; }
    const now = live(frameId, device);
    if (now && "target" in now) enterInteract(now.target);
  }, [live]);
  useEffect(() => {
    const want = pending.current;
    if (!want || selected.size !== 1 || !selected.has(want.frameId)) return;
    pending.current = null;
    const now = live(want.frameId, want.device);
    if (now && "target" in now) enterInteract(now.target);
  }, [selected, live]);
  enterRef.current = enter;

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const got = gatePreviewMessage(e, (frameId, device) => { const now = live(frameId, device); return now && "target" in now ? now.target : null; });
      if (!got) return;
      const a = got.active;
      if (got.kind === "select") {
        const m = got.msg;
        setSiteSelection({ makeId: a.makeId, rev: a.rev, page: a.page, stashId: m.stashId, tag: m.tag, text: m.text ?? "" }, { surface: "canvas", canvasId: a.canvasId, frameId: a.frameId }, m.section !== undefined && m.shared !== undefined ? { section: m.section, shared: m.shared } : undefined);
        return;
      }
      if (got.key === "Escape" || got.key === "zoom-exit") return exitInteract("frame");
      const read = (id: string) => getFrame(props.current.doc, id) ?? undefined;
      const shown = read(a.frameId), state = qc.getQueryData<SiteState>(siteKey(a.makeId));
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

  useEffect(() => postHighlights(entry?.selection ?? null), [entry]);
  useEffect(() => { if (entry?.owner.surface === "panel" && getActivePreview()?.canvasId === canvasId) exitInteract("keep"); }, [entry, canvasId]);
  useEffect(() => {
    if (!mine) return;
    const now = live(mine.frameId, mine.device);
    if (!now || "gone" in now || "culled" in now) return exitInteract(now ? "host" : "frame");
    const t = now.target;
    if (t.makeId !== mine.makeId || t.page !== mine.page || t.rev !== mine.rev) return exitInteract("frame");
    if (selected.size !== 1 || !selected.has(mine.frameId)) exitInteract("keep");
  });

  const navKey = `${zoom}|${view?.left}|${view?.top}|${view?.right}|${view?.bottom}`, lastNav = useRef(navKey);
  useEffect(() => { if (lastNav.current !== navKey) { lastNav.current = navKey; if (getActivePreview()?.canvasId === canvasId) exitInteract("frame"); } }, [navKey, canvasId]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (getActivePreview()?.canvasId !== canvasId) return;
      const t = e.target instanceof Element ? e.target : null;
      if (t?.matches("iframe[data-interact]") || t?.closest("[data-site-interact-control]")) return;
      exitInteract(t && (t.closest(TEXT_ENTRY) || t.closest('[data-testid="agent-dock"], [data-hotkey-boundary]')) ? "keep" : "frame");
    };
    let check = 0;
    const onFocusMove = () => {
      clearTimeout(check);
      check = window.setTimeout(() => {
        const at = document.activeElement;
        if (getActivePreview()?.canvasId !== canvasId || !at || at === document.body || at.matches("iframe[data-interact]") || at.closest("[data-site-interact-control]")) return;
        exitInteract("keep");
      }, 0);
    };
    document.addEventListener("pointerdown", onDown, true); document.addEventListener("focusin", onFocusMove, true); window.addEventListener("blur", onFocusMove);
    return () => { clearTimeout(check); document.removeEventListener("pointerdown", onDown, true); document.removeEventListener("focusin", onFocusMove, true); window.removeEventListener("blur", onFocusMove); };
  }, [canvasId]);

  useEffect(() => {
    const frameOf = (t: EventTarget | null) => (t instanceof Element ? t.closest<HTMLElement>('[data-testid^="maker-frame-"][role="group"]') : null)?.dataset.testid?.slice("maker-frame-".length) ?? null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented) return;
      const id = frameOf(e.target), p = props.current;
      if (!id || (e.target as HTMLElement).dataset.testid !== `maker-frame-${id}` || p.selected.size !== 1 || !p.selected.has(id)) return;
      const now = live(id, "desktop");
      if (now && "target" in now) { e.preventDefault(); e.stopPropagation(); enterInteract(now.target); }
    };
    const onDbl = (e: MouseEvent) => {
      const id = frameOf(e.target);
      if (!id || (e.target instanceof Element && e.target.closest("[data-hotkey-boundary]"))) return;
      const now = live(id, "desktop");
      if (now && "target" in now) enter(id, "desktop");
    };
    document.addEventListener("keydown", onKey, true); document.addEventListener("dblclick", onDbl);
    return () => { document.removeEventListener("keydown", onKey, true); document.removeEventListener("dblclick", onDbl); };
  }, [live, enter]);

  useEffect(() => () => { if (getActivePreview()?.canvasId === canvasId) exitInteract("keep"); }, [canvasId]);
  return null;
}

export function FrameDevices({ canvasId, frame, kids, zoom, view, select, onNodeDown }: { canvasId: string; frame: FrameNode; kids: number; zoom: number; view: View; select?: (ids: string[]) => void; onNodeDown?: (e: ReactPointerEvent, id: string) => void }) {
  const px = 1 / Math.max(zoom, 0.01), binding = useSiteBinding(frame.makeId), builtView = useFrameBuiltView(frame.id), page = useFramePage(frame.id), devicesFrame = useDevicesFrame(), active = useActivePreview();
  const lastDown = useRef<{ device: ViewDevice; at: number; x: number; y: number } | null>(null);
  return (
    <>
      {SIDE_DEVICES.map((d) => {
        const now = liveView({ canvasId, frame, kids, builtView, state: binding.gone ? null : binding.data, page, devicesFrame, view, device: d.id, ownerOf: NO_OWNER });
        if (!now || !("target" in now)) return null;
        const r = viewRect(frame, d.id), on = active?.canvasId === canvasId && active.frameId === frame.id && active.device === d.id;
        return (
          <div key={d.id} className="absolute" style={{ left: r.l, top: r.t, width: d.width, height: d.height }} data-testid={`site-device-view-${d.id}-${frame.id}`}>
            <Button variant="quiet" size="sm" style={{ transform: `scale(${px})` }} className={cn("pointer-events-auto absolute bottom-full left-0 mb-1.5 w-max origin-bottom-left px-2 whitespace-nowrap", on ? "text-white" : "text-muted-foreground")} aria-label={on ? `${d.label} ${d.width}, interacting` : `Interact with the ${d.label.toLowerCase()} view, ${d.width} wide`} onPointerDown={(e) => e.stopPropagation()} onClick={() => (on ? exitInteract("frame") : requestInteract(frame.id, d.id))} data-site-interact-control="" data-testid={`site-device-label-${d.id}-${frame.id}`}>
              {d.label}<span className="tabular-nums opacity-70">{d.width}</span>{on && <span>· Interacting</span>}
            </Button>
            <div className={cn("pointer-events-auto absolute inset-0 overflow-hidden bg-paper outline", on ? "outline-brand" : "outline-gray-800/60", !on && !frame.locked && "cursor-grab")} style={{ outlineWidth: on ? 2 * px : 1 }} onPointerDown={(e) => {
              if (on || (e.button !== 0 && e.pointerType === "mouse")) return;
              const t = Date.now(), prev = lastDown.current;
              const isDbl = e.detail >= 2 || (!!prev && prev.device === d.id && t - prev.at < 400 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 8);
              if (isDbl) {
                lastDown.current = null;
                e.stopPropagation();
                requestInteract(frame.id, d.id);
                return;
              }
              lastDown.current = { device: d.id, at: t, x: e.clientX, y: e.clientY };
              if (onNodeDown) onNodeDown(e, frame.id);
              else { e.stopPropagation(); select?.([frame.id]); }
            }} onDoubleClick={() => requestInteract(frame.id, d.id)}>
              <CanvasPreview target={now.target} file={now.file} title={`${d.label} preview: ${now.title}`} width={d.width} height={d.height} testid={`site-device-preview-${d.id}-${frame.id}`} />
            </div>
          </div>
        );
      })}
    </>
  );
}
