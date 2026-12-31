"use client";
import { ScopedIframe, ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
import { layerMediaCss, layerSrc, nodeCss, frameLocalBox, NO_FILL_CANVAS } from "@/maker/node-css";
import { TEXT_NODE_MAX, type FrameNode, type NativeNode, type TextNode } from "@stash/schema";
import { memo, useCallback, useEffect, useMemo, useLayoutEffect, useRef, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { coarseHit, Handles } from "@/canvas/Handles";
import { ReferencePin } from "@/canvas/ReferenceEditor";
import { LockMark } from "@/canvas/LockMark";
import { SelectionRing } from "@/canvas/SelectionRing";
import type { Handle as ResizeHandle } from "@/canvas/resize";
import { Badge } from "@/ui";
import { frameDecor } from "./frame-decor";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { useFrameWorking } from "@/agent-ui/store";
import { useCanvasJobs, useFrameBusy } from "@/agent-ui/key-state";
import { Loader2 } from "lucide-react";
import { isSitePageView } from "@stash/doc";
import { resolveFramePage, useBuiltCover, useSiteBinding, viewOwner } from "@/maker/site/binding";
import { CanvasPreview } from "@/maker/site/interact-layer";
import { previewUrl } from "@/maker/site/client";
import { useFrameBarWidth, useFrameBuiltView, useFramePage } from "@/maker/site/frame-view";
import { ShotFace, shotFaceLevel } from "@/maker/storyboard/ShotFace";
import type { Guide } from "./snap";

const SITE_NOTE = { unavailable: "Preview not available here. Open the site panel.", unreadable: "Preview could not load. Open the site panel.", "page-gone": "Page no longer available", "owner-gone": "Site owner unavailable", unbuilt: "Site not built yet" } as const;
const SITE_MARK = { ready: "Build ready, source view", stale: "Build ready, source view (may be out of date)", unreadable: "Preview could not load" } as const;
const CORNER = "pointer-events-none absolute top-2 right-2 whitespace-nowrap";

// Laid out in screen pixels, then scaled back, so the text wraps to the frame at every zoom.
const FrameNote = ({ frame, px, children, ...data }: { frame: FrameNode; px: number; children: string; "data-testid": string; "data-state"?: string }) => (
  <p {...data} className="pointer-events-none absolute top-0 left-0 grid origin-top-left place-items-center p-2 text-center text-xs text-muted-foreground" style={{ width: frame.width / px, height: frame.height / px, transform: `scale(${px})` }}>
    <span className="inner-rim rounded-row bg-surface px-3 py-1.5">{children}</span>
  </p>
);

function FrameSiteBuild({ frame, makeId, canvasId, source, px, fallback, ownerOf }: { frame: FrameNode; makeId: string | null; canvasId: string | undefined; source: boolean; px: number; fallback: ReactNode; ownerOf: (frameId: string) => FrameNode | undefined }) {
  const { data, error, gone } = useSiteBinding(makeId), stale = !!error && !gone, builtView = useFrameBuiltView(frame.id), framePage = useFramePage(frame.id);
  const google = useAgentCapabilities().authorityKey !== null, badgeStyle = { transform: `scale(${px})`, transformOrigin: "top right" };
  if (source && !builtView) {
    const state = gone ? "unreadable" : data && data.rev >= 1 ? (stale ? "stale" : "ready") : null;
    return state ? <Badge data-testid={`maker-frame-source-mark-${frame.id}`} data-state={state} className={CORNER} style={badgeStyle}>{SITE_MARK[state]}</Badge> : null;
  }
  const cover = (body: ReactNode) => (source ? <div data-testid={`maker-frame-built-${frame.id}`} className="absolute inset-0" style={{ background: frame.background ?? "#fff" }}>{body}</div> : body);
  const note = (state: keyof typeof SITE_NOTE) => <FrameNote frame={frame} px={px} data-testid={`maker-frame-site-state-${frame.id}`} data-state={state}>{SITE_NOTE[state]}</FrameNote>;
  const pageView = isSitePageView(frame);
  if (gone || (!data && error)) return cover(note(pageView ? "owner-gone" : "unreadable"));
  if (pageView && google && (!makeId || data)) return note("unavailable");
  if (pageView && !makeId) return note("owner-gone");
  if (pageView && data && data.rev < 1) return note(viewOwner(data, frame, canvasId, ownerOf) ? "unbuilt" : "owner-gone");
  if (!data || data.rev < 1 || !makeId) return source ? null : fallback;
  const shown = resolveFramePage(data, frame, canvasId, google ? "index" : framePage, ownerOf);
  if ("problem" in shown || !canvasId) return cover(note("problem" in shown ? shown.problem : "unavailable"));
  const { page } = shown, title = page.title || "Home";
  return cover(
    <>
      {google ? (
        <ScopedIframe data-testid={`maker-frame-site-${frame.id}`} src={previewUrl(makeId, data.rev, page.file)} title={`Site preview: ${title}`} sandbox="allow-scripts" referrerPolicy="no-referrer" tabIndex={-1} inert aria-hidden="true" className="absolute top-0 left-0 block border-0" style={{ width: frame.width, height: frame.height, pointerEvents: "none" }} />
      ) : (
        <CanvasPreview target={{ canvasId, frameId: frame.id, makeId, page: page.path, rev: data.rev, device: "desktop" }} file={page.file} title={`Site preview: ${title}`} width={frame.width} height={frame.height} testid={`maker-frame-site-${frame.id}`} />
      )}
      <span data-testid={`maker-frame-site-status-${frame.id}`} className="sr-only">{`Site preview: ${title}, revision ${data.rev}`}</span>
      {stale && <Badge data-testid={`maker-frame-site-stale-${frame.id}`} className={CORNER} style={badgeStyle}>Preview may be out of date</Badge>}
    </>,
  );
}

export const NODE_LABEL: Record<NativeNode["type"], string> = { text: "Text", layer: "Layer", shape: "Shape", swatch: "Swatch" };

interface FrameLayerProps {
  canvasId?: string; frames: FrameNode[]; childrenOf: Map<string, NativeNode[]>; selected: ReadonlySet<string>; zoom: number;
  view: { left: number; top: number; right: number; bottom: number }; editingId: string | null; dropTargetId: string | null;
  draggedOut?: ReadonlySet<string>; guides: Guide[]; handles?: boolean;
  onNodeDown: (e: ReactPointerEvent, id: string) => void; onResizeDown: (e: ReactPointerEvent, id: string, handle?: ResizeHandle) => void;
  openReference?: (id: string) => void; onEditText: (id: string) => void;
  onCommitText: (id: string, text: string, measuredHeight: number) => boolean | void; onCancelEdit: () => void;
}

const EMPTY: NativeNode[] = [], NO_OWNER = (): FrameNode | undefined => undefined, NO_IDS: ReadonlySet<string> = new Set();

export function FrameLayer(p: FrameLayerProps) {
  const byId = useMemo(() => new Map(p.frames.map((f) => [f.id, f])), [p.frames]), ownerOf = useCallback((id: string) => byId.get(id), [byId]);
  useCanvasJobs(p.canvasId);
  const margin = 200 / Math.max(p.zoom, 0.01);
  const inView = (f: FrameNode) => f.left + f.width / 2 > p.view.left - margin && f.left - f.width / 2 < p.view.right + margin && f.top + f.height / 2 > p.view.top - margin && f.top - f.height / 2 < p.view.bottom + margin;
  const editingFrame = p.editingId ? [...p.childrenOf].find(([, kids]) => kids.some((k) => k.id === p.editingId))?.[0] : undefined;
  return (
    <>
      {p.frames.filter((f) => inView(f) || f.id === editingFrame).map((f) => (
        <FrameView key={f.id} frame={f} canvasId={p.canvasId} kids={p.childrenOf.get(f.id) ?? EMPTY} ownerOf={isSitePageView(f) ? ownerOf : NO_OWNER} selected={p.selected} zoom={p.zoom} editingId={p.editingId} dropTarget={p.dropTargetId === f.id} draggedOut={p.draggedOut ?? NO_IDS} guides={p.guides} handles={p.handles ?? true} onNodeDown={p.onNodeDown} onResizeDown={p.onResizeDown} openReference={p.openReference} onEditText={p.onEditText} onCommitText={p.onCommitText} onCancelEdit={p.onCancelEdit} />
      ))}
    </>
  );
}

type FrameViewProps = Omit<FrameLayerProps, "frames" | "childrenOf" | "view" | "dropTargetId"> & { frame: FrameNode; kids: NativeNode[]; dropTarget: boolean; ownerOf: (frameId: string) => FrameNode | undefined };

const FrameView = memo(function FrameView(p: FrameViewProps) {
  const { frame: f, canvasId, kids, ownerOf, selected, zoom, editingId, dropTarget, draggedOut, guides, handles } = p;
  const frameSelected = selected.has(f.id), childSelected = kids.some((k) => selected.has(k.id)), px = 1 / zoom;
  const decor = frameDecor(f), barRoom = useFrameBarWidth(f.id), labelHidden = barRoom > 0 && f.width * zoom - (barRoom + 8) < 24;
  const ownChat = useAgentCapabilities().authorityKey === null, busy = useFrameBusy(f.id), working = useFrameWorking(canvasId, f.id);
  const siteCard = f.makeType === "site" && !f.locked && ownChat;
  const layers = (covered: boolean) => kids.map((n) => editingId === n.id && n.type === "text"
    ? <TextEditor key={n.id} frame={f} node={n} onCommit={p.onCommitText} onCancel={p.onCancelEdit} />
    : <NativeView key={n.id} frame={f} node={n} zoom={zoom} openReference={p.openReference} covered={covered} out={draggedOut?.has(n.id)} onNodeDown={p.onNodeDown} onEditText={p.onEditText} />);
  const face = !kids.length && f.makeType === "storyboard" ? shotFaceLevel(f, zoom) : null;
  const hint = face ? (face === "none" ? null : <ShotFace frame={f} level={face} />) : !kids.length && frameSelected && !siteCard && !isSitePageView(f)
    ? <FrameNote frame={f} px={px} data-testid={`maker-frame-empty-${f.id}`}>Drop references here</FrameNote> : null;
  const coarse = coarseHit(12, px), s = 12 * px;
  return (
    <div data-testid={`maker-frame-${f.id}`} data-make-type={f.makeType} data-selected={frameSelected || undefined} role="group" aria-roledescription="frame" aria-label={`Frame ${f.name}, ${Math.round(f.width)} by ${Math.round(f.height)}`} tabIndex={0} onPointerDown={(e) => p.onNodeDown(e, f.id)} className={`${f.locked ? "group/lock " : ""}absolute select-none focus-visible:outline-none`} style={{ left: f.left - f.width / 2, top: f.top - f.height / 2, width: f.width, height: f.height, cursor: f.locked ? "default" : "grab", visibility: f.visible === false ? "hidden" : undefined }}>
      <div data-testid={`maker-frame-label-${f.id}`} aria-hidden className={"absolute bottom-full left-0 truncate pb-1.5 text-xs leading-none whitespace-nowrap " + (zoom >= 0.5 && (f.makeType === "motion" || f.makeType === "ad") ? "pt-[13px] pointer-coarse:pt-[25px] " : "") + (frameSelected ? "text-white" : "text-muted-foreground")} style={{ width: barRoom && !labelHidden ? f.width * zoom - (barRoom + 8) : f.width * zoom, visibility: labelHidden ? "hidden" : undefined, transform: `scale(${px})`, transformOrigin: "bottom left" }}>
        <span className="font-medium">{f.name}</span><span className="ml-1.5 text-muted-foreground tabular-nums">{Math.round(f.width)} × {Math.round(f.height)}</span>
      </div>
      {decor?.bezel ? <div data-testid={`maker-frame-bezel-${f.id}`} aria-hidden className="pointer-events-none absolute ring-1 ring-gray-800/80" style={{ inset: -decor.bezel, borderRadius: decor.radius + decor.bezel, background: "#0b0b0c" }} /> : null}
      <div data-testid={`maker-frame-clip-${f.id}`} className="relative size-full overflow-hidden ring-1 ring-gray-800/60" style={{ background: f.background ?? NO_FILL_CANVAS, borderRadius: decor?.radius }}>
        {f.makeType === "site" && f.makeId && f.visible !== false && kids.length ? <CoverableKids frameId={f.id} makeId={f.makeId}>{layers}</CoverableKids> : layers(false)}
        {f.makeType === "site" && (f.makeId || isSitePageView(f)) && f.visible !== false ? <FrameSiteBuild frame={f} makeId={f.makeId} canvasId={canvasId} source={kids.length > 0} px={px} fallback={hint} ownerOf={ownerOf} /> : hint}
        {(busy || working) && <Badge data-testid={`maker-frame-busy-${f.id}`} role="status" className={CORNER + " inline-flex items-center gap-1"} style={{ transform: `scale(${px})`, transformOrigin: "top right" }}><Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />{working ? "Working" : "Generating"}</Badge>}
      </div>
      <div className="pointer-events-none absolute inset-0" aria-hidden={!frameSelected && !childSelected}>
        {(frameSelected || dropTarget) && <SelectionRing width={(dropTarget ? 3 : 2) * px} style={{ borderRadius: decor?.radius }} />}
        {frameSelected && decor && (["safeTop", "safeBottom"] as const).filter((k) => decor[k] > 0).map((k) => <div key={k} data-testid={`maker-frame-safe-${k === "safeTop" ? "top" : "bottom"}-${f.id}`} className="absolute right-0 left-0 border-t border-dashed border-brand/60" style={{ [k === "safeTop" ? "top" : "bottom"]: decor[k], borderTopWidth: px }} />)}
        {dropTarget && <Badge className="absolute top-2 left-2 whitespace-nowrap" style={{ transform: `scale(${px})`, transformOrigin: "top left" }}>Drop as layer</Badge>}
        {kids.filter((k) => selected.has(k.id)).map((k) => (
          <div key={k.id} className="absolute" style={frameLocalBox(f, k)}>
            <SelectionRing width={1.5 * px} />
            {handles && !k.locked && editingId !== k.id && <button type="button" data-testid={`maker-resize-${k.id}`} aria-label={`Resize ${NODE_LABEL[k.type]} ${k.name}`} onPointerDown={(e) => p.onResizeDown(e, k.id)} className={"pointer-events-auto absolute cursor-nwse-resize border-paper bg-brand " + coarse.className} style={{ ...coarse.style, width: s, height: s, right: -s / 2, bottom: -s / 2, borderWidth: px }} />}
          </div>
        ))}
        {f.locked && <LockMark testId={`maker-frame-lock-mark-${f.id}`} zoom={zoom} shown={frameSelected} />}
        {handles && frameSelected && !f.locked && <div className="pointer-events-auto"><Handles zoom={zoom} label={`Resize frame ${f.name}`} testId={(h) => (h === "se" ? `maker-resize-${f.id}` : `maker-resize-${f.id}-${h}`)} onDown={(e, h) => p.onResizeDown(e, f.id, h)} /></div>}
        {childSelected && guides.map((g, i) => <div key={i} data-testid="maker-guide" className="absolute bg-like" style={g.axis === "x" ? { left: g.at - (f.left - f.width / 2), top: 0, width: px, height: f.height } : { top: g.at - (f.top - f.height / 2), left: 0, height: px, width: f.width }} />)}
      </div>
    </div>
  );
});

const CoverableKids = ({ frameId, makeId, children }: { frameId: string; makeId: string; children: (covered: boolean) => ReactNode }) => children(useBuiltCover(frameId, makeId, true));

const NativeView = memo(function NativeView({ frame, node: n, zoom, covered = false, out = false, onNodeDown, openReference, onEditText }: {
  frame: FrameNode; node: NativeNode; zoom: number; covered?: boolean; out?: boolean; onNodeDown: FrameLayerProps["onNodeDown"]; openReference?: (id: string) => void; onEditText: (id: string) => void;
}) {
  const { css } = nodeCss(frame, n), name = n.type === "text" ? n.text.slice(0, 60) || n.name : n.name;
  return (
    <div data-testid={`maker-node-${n.id}`} data-node-type={n.type} role="group" aria-roledescription={`${NODE_LABEL[n.type].toLowerCase()} layer`} aria-label={`${NODE_LABEL[n.type]}: ${name}${n.type === "layer" && n.referenceRole ? ", " + n.referenceRole : ""}`} tabIndex={0} inert={covered || undefined} onPointerDown={(e) => onNodeDown(e, n.id)} onDoubleClick={n.type === "text" && !n.locked ? (e) => (e.stopPropagation(), onEditText(n.id)) : undefined} data-dragged-out={out || undefined} style={{ ...(css as CSSProperties), cursor: n.locked ? "default" : n.type === "text" ? "text" : "grab", ...(out ? { visibility: "hidden" } : null) }}>
      {!out && <NodeBody node={n} />}
      {!out && !covered && n.visible !== false && n.type === "layer" && (n.referenceNote || n.referenceRole) && <ReferencePin node={n} zoom={zoom} open={openReference} />}
    </div>
  );
});

function NodeBody({ node: n }: { node: NativeNode }) {
  if (n.type === "text") return <>{n.text}</>;
  if (n.type !== "layer") return null;
  return n.mediaKind === "video" ? (n.visible === false ? null : <ScopedVideo src={layerSrc(n)} muted loop playsInline autoPlay preload="metadata" style={layerMediaCss(n) as CSSProperties} />) : <ScopedImg src={layerSrc(n)} alt="" draggable={false} style={layerMediaCss(n) as CSSProperties} />;
}

export const DragOutPreview = ({ ids, byId }: { ids: readonly string[]; byId: ReadonlyMap<string, FrameNode | NativeNode> }) => (
  <>{ids.map((id) => {
    const n = byId.get(id), f = n && n.type !== "frame" ? byId.get(n.parentId) : undefined;
    return !n || n.type === "frame" || f?.type !== "frame" ? null : (
      <div key={id} data-testid={`maker-drag-preview-${id}`} aria-hidden className="pointer-events-none absolute" style={{ left: f.left - f.width / 2, top: f.top - f.height / 2, width: f.width, height: f.height }}>
        <div style={nodeCss(f, n).css as CSSProperties}><NodeBody node={n} /></div>
      </div>
    );
  })}</>
);

function TextEditor({ frame, node, onCommit, onCancel }: { frame: FrameNode; node: TextNode; onCommit: FrameLayerProps["onCommitText"]; onCancel: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null), done = useRef(false), opened = useRef(node.text), { box, css } = nodeCss(frame, node);
  useLayoutEffect(() => { ref.current?.focus({ preventScroll: true }); ref.current?.select(); }, []);
  const grow = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = `${box.height}px`; // scrollHeight is never less than the height it has, so lines taken out again must not count
    el.style.height = `${Math.max(box.height, el.scrollHeight)}px`;
  };
  useEffect(grow, []); // eslint-disable-line react-hooks/exhaustive-deps
  const commit = () => {
    if (done.current) return;
    done.current = true;
    const el = ref.current!;
    if (el.value === opened.current) return onCancel();
    if (onCommit(node.id, el.value, el.scrollHeight) === false) done.current = false;
  };
  return (
    <textarea ref={ref} data-testid={`maker-text-editor-${node.id}`} aria-label={`Edit text ${node.name}`} defaultValue={node.text} maxLength={TEXT_NODE_MAX} spellCheck={false} className="caret-brand ring-[1.5px] ring-brand" onInput={grow} onBlur={commit} onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") { e.preventDefault(); done.current = true; onCancel(); } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(); } }} style={{ ...(css as CSSProperties), transformOrigin: `50% ${box.height / 2}px`, resize: "none", border: 0, padding: 0, margin: 0, background: "transparent", outline: "none", overflow: "hidden" }} />
  );
}
