"use client";
import { ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
import { layerMediaCss, layerSrc, nodeCss, frameLocalBox, NO_FILL_CANVAS } from "@/maker/node-css";
import { TEXT_NODE_MAX, type FrameNode, type NativeNode, type TextNode } from "@stash/schema";
import { memo, useCallback, useEffect, useMemo, useLayoutEffect, useRef, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { coarseHit, Handles } from "@/canvas/Handles";
import { ReferencePin } from "@/canvas/ReferenceEditor";
import { LockMark } from "@/canvas/LockMark";
import type { Handle as ResizeHandle } from "@/canvas/resize";
import { frameDecor } from "./frame-decor";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { useFrameWorking } from "@/agent-ui/store";
import { useCanvasJobs, useFrameBusy } from "@/agent-ui/key-state";
import { Loader2 } from "lucide-react";
import { isSitePageView } from "@stash/doc";
import { useBuiltCover } from "@/maker/site/binding";
import { useFrameBarWidth } from "@/maker/site/frame-view";
import { FrameSiteBuild } from "./FrameSiteBuild";
import { ShotFace, shotFaceLevel } from "@/maker/storyboard/ShotFace";
import type { Guide } from "./snap";

export const NODE_LABEL: Record<NativeNode["type"], string> = { text: "Text", layer: "Layer", shape: "Shape", swatch: "Swatch" };

interface FrameLayerProps {
  canvasId?: string; frames: FrameNode[]; childrenOf: Map<string, NativeNode[]>; selected: ReadonlySet<string>; zoom: number;
  view: { left: number; top: number; right: number; bottom: number }; editingId: string | null; dropTargetId: string | null;
  draggedOut?: ReadonlySet<string>; guides: Guide[]; handles?: boolean;
  onNodeDown: (e: ReactPointerEvent, id: string) => void; onResizeDown: (e: ReactPointerEvent, id: string, handle?: ResizeHandle) => void;
  openReference?: (id: string) => void; onEditText: (id: string) => void;
  onCommitText: (id: string, text: string, measuredHeight: number) => boolean | void; onCancelEdit: () => void;
}

const EMPTY: NativeNode[] = [];
const NO_OWNER = (): FrameNode | undefined => undefined;
const NO_IDS: ReadonlySet<string> = new Set();

export function FrameLayer(p: FrameLayerProps) {
  const byId = useMemo(() => new Map(p.frames.map((f) => [f.id, f])), [p.frames]);
  const ownerOf = useCallback((id: string) => byId.get(id), [byId]);
  useCanvasJobs(p.canvasId);
  const margin = 200 / Math.max(p.zoom, 0.01);
  const inView = (f: FrameNode) =>
    f.left + f.width / 2 > p.view.left - margin && f.left - f.width / 2 < p.view.right + margin &&
    f.top + f.height / 2 > p.view.top - margin && f.top - f.height / 2 < p.view.bottom + margin;
  const editingFrame = p.editingId ? [...p.childrenOf].find(([, kids]) => kids.some((k) => k.id === p.editingId))?.[0] : undefined;
  return (
    <>
      {p.frames.filter((f) => inView(f) || f.id === editingFrame).map((f) => (
        <FrameView
          key={f.id} frame={f} canvasId={p.canvasId} kids={p.childrenOf.get(f.id) ?? EMPTY}
          ownerOf={isSitePageView(f) ? ownerOf : NO_OWNER} selected={p.selected} zoom={p.zoom}
          editingId={p.editingId} dropTarget={p.dropTargetId === f.id} draggedOut={p.draggedOut ?? NO_IDS}
          guides={p.guides} handles={p.handles ?? true} onNodeDown={p.onNodeDown} onResizeDown={p.onResizeDown}
          openReference={p.openReference} onEditText={p.onEditText} onCommitText={p.onCommitText} onCancelEdit={p.onCancelEdit}
        />
      ))}
    </>
  );
}

type FrameViewProps = Omit<FrameLayerProps, "frames" | "childrenOf" | "view" | "dropTargetId"> & {
  frame: FrameNode; kids: NativeNode[]; dropTarget: boolean; ownerOf: (frameId: string) => FrameNode | undefined;
};

const FrameView = memo(function FrameView(p: FrameViewProps) {
  const { frame: f, canvasId, kids, ownerOf, selected, zoom, editingId, dropTarget, draggedOut, guides, handles } = p;
  const frameSelected = selected.has(f.id), childSelected = kids.some((k) => selected.has(k.id)), px = 1 / zoom;
  const decor = frameDecor(f), barRoom = useFrameBarWidth(f.id), labelHidden = barRoom > 0 && f.width * zoom - (barRoom + 8) < 24;
  const ownChat = useAgentCapabilities().authorityKey === null, busy = useFrameBusy(f.id), working = useFrameWorking(canvasId, f.id);
  const siteCard = f.makeType === "site" && !f.locked && ownChat;
  const layers = (covered: boolean) => kids.map((n) =>
    editingId === n.id && n.type === "text"
      ? <TextEditor key={n.id} frame={f} node={n} onCommit={p.onCommitText} onCancel={p.onCancelEdit} />
      : <NativeView key={n.id} frame={f} node={n} zoom={zoom} openReference={p.openReference} covered={covered} out={draggedOut?.has(n.id)} onNodeDown={p.onNodeDown} onEditText={p.onEditText} />,
  );
  const face = !kids.length && f.makeType === "storyboard" ? shotFaceLevel(f, zoom) : null;
  const hint = face ? (face === "none" ? null : <ShotFace frame={f} level={face} />)
    : !kids.length && frameSelected && !siteCard && !isSitePageView(f)
      ? <p data-testid={`maker-frame-empty-${f.id}`} className="pointer-events-none absolute inset-0 grid place-items-center p-4 text-center text-muted-foreground" style={{ fontSize: 13 * px }}>Drop library items here, or add text and shapes from the toolbar.</p>
      : null;
  return (
    <div
      data-testid={`maker-frame-${f.id}`} data-make-type={f.makeType} data-selected={frameSelected || undefined}
      role="group" aria-roledescription="frame" aria-label={`Frame ${f.name}, ${Math.round(f.width)} by ${Math.round(f.height)}`}
      tabIndex={0} onPointerDown={(e) => p.onNodeDown(e, f.id)} className={`${f.locked ? "group/lock " : ""}absolute select-none focus-visible:outline-none`}
      style={{ left: f.left - f.width / 2, top: f.top - f.height / 2, width: f.width, height: f.height, cursor: f.locked ? "default" : "grab", visibility: f.visible === false ? "hidden" : undefined }}
    >
      <div
        data-testid={`maker-frame-label-${f.id}`} aria-hidden
        className={"absolute bottom-full left-0 truncate pb-1.5 text-[11px] leading-none whitespace-nowrap " + (zoom >= 0.5 && (f.makeType === "motion" || f.makeType === "ad") ? "pt-[15px] pointer-coarse:pt-[27px] " : "") + (frameSelected ? "text-white" : "text-muted-foreground")}
        style={{ width: barRoom && !labelHidden ? f.width * zoom - (barRoom + 8) : f.width * zoom, visibility: labelHidden ? "hidden" : undefined, transform: `scale(${px})`, transformOrigin: "bottom left" }}
      ><span className="font-medium">{f.name}</span><span className="ml-1.5 tabular-nums opacity-70">{Math.round(f.width)} × {Math.round(f.height)}</span></div>
      {decor?.bezel ? <div data-testid={`maker-frame-bezel-${f.id}`} aria-hidden className="pointer-events-none absolute" style={{ inset: -decor.bezel, borderRadius: decor.radius + decor.bezel, background: "#0b0b0c", boxShadow: "0 0 0 1px rgb(var(--gray-800) / 0.8)" }} /> : null}
      <div data-testid={`maker-frame-clip-${f.id}`} className="relative size-full overflow-hidden" style={{ background: f.background ?? NO_FILL_CANVAS, boxShadow: "0 0 0 1px rgb(var(--gray-800) / 0.6)", borderRadius: decor?.radius }}>
        {f.makeType === "site" && f.makeId && f.visible !== false && kids.length ? <CoverableKids frameId={f.id} makeId={f.makeId}>{layers}</CoverableKids> : layers(false)}
        {f.makeType === "site" && (f.makeId || isSitePageView(f)) && f.visible !== false
          ? <FrameSiteBuild frame={f} makeId={f.makeId} canvasId={canvasId} source={kids.length > 0} px={px} fallback={hint} ownerOf={ownerOf} />
          : hint}
        {(busy || working) && (
          <span data-testid={`maker-frame-busy-${f.id}`} role="status" className="pointer-events-none absolute top-2 right-2 inline-flex items-center gap-1 rounded-full bg-black/70 px-2 py-0.5 text-[11px] whitespace-nowrap text-white" style={{ transform: `scale(${px})`, transformOrigin: "top right" }}>
            <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />{working ? "Working" : "Generating"}
          </span>
        )}
      </div>
      <div className="pointer-events-none absolute inset-0" aria-hidden={!frameSelected && !childSelected}>
        {(frameSelected || dropTarget) && <div className="absolute inset-0" style={{ boxShadow: `0 0 0 ${(dropTarget ? 3 : 2) * px}px rgb(var(--brand))`, borderRadius: decor?.radius }} />}
        {frameSelected && decor && (["safeTop", "safeBottom"] as const).filter((k) => decor[k] > 0).map((k) => (
          <div key={k} data-testid={`maker-frame-safe-${k === "safeTop" ? "top" : "bottom"}-${f.id}`} className="absolute right-0 left-0" style={{ [k === "safeTop" ? "top" : "bottom"]: decor[k], borderTop: `${px}px dashed rgb(var(--brand) / 0.6)` }} />
        ))}
        {dropTarget && <span className="absolute top-2 left-2 rounded-full bg-[rgb(var(--brand))] px-2 py-0.5 text-[11px] text-white" style={{ transform: `scale(${px})`, transformOrigin: "top left" }}>Drop as layer</span>}
        {kids.filter((k) => selected.has(k.id)).map((k) => (
          <div key={k.id} className="absolute" style={{ ...frameLocalBox(f, k), boxShadow: `0 0 0 ${1.5 * px}px rgb(var(--brand))` }}>
            {handles && !k.locked && editingId !== k.id && <Handle id={k.id} label={`Resize ${NODE_LABEL[k.type]} ${k.name}`} px={px} onResizeDown={p.onResizeDown} />}
          </div>
        ))}
        {f.locked && <LockMark testId={`maker-frame-lock-mark-${f.id}`} zoom={zoom} shown={frameSelected} />}
        {handles && frameSelected && !f.locked && (
          <div className="pointer-events-auto">
            <Handles zoom={zoom} label={`Resize frame ${f.name}`} testId={(h) => (h === "se" ? `maker-resize-${f.id}` : `maker-resize-${f.id}-${h}`)} onDown={(e, h) => p.onResizeDown(e, f.id, h)} />
          </div>
        )}
        {childSelected && guides.map((g, i) => (
          <div key={i} data-testid="maker-guide" className="absolute bg-[rgb(var(--like))]" style={g.axis === "x"
            ? { left: g.at - (f.left - f.width / 2), top: 0, width: px, height: f.height }
            : { top: g.at - (f.top - f.height / 2), left: 0, height: px, width: f.width }} />
        ))}
      </div>
    </div>
  );
});

const CoverableKids = ({ frameId, makeId, children }: { frameId: string; makeId: string; children: (covered: boolean) => ReactNode }) => children(useBuiltCover(frameId, makeId, true));

function Handle({ id, label, px, onResizeDown }: { id: string; label: string; px: number; onResizeDown: (e: ReactPointerEvent, id: string) => void }) {
  const s = 12 * px, coarse = coarseHit(12, px);
  return (
    <button
      type="button" data-testid={`maker-resize-${id}`} aria-label={label} onPointerDown={(e) => onResizeDown(e, id)}
      className={"pointer-events-auto absolute cursor-nwse-resize rounded-sm border-white bg-[rgb(var(--brand))] " + coarse.className}
      style={{ ...coarse.style, width: s, height: s, right: -s / 2, bottom: -s / 2, borderWidth: px }}
    />
  );
}

const NativeView = memo(function NativeView({ frame, node: n, zoom, covered = false, out = false, onNodeDown, openReference, onEditText }: {
  frame: FrameNode; node: NativeNode; zoom: number; covered?: boolean; out?: boolean;
  onNodeDown: FrameLayerProps["onNodeDown"]; openReference?: (id: string) => void; onEditText: (id: string) => void;
}) {
  const { css } = nodeCss(frame, n), name = n.type === "text" ? n.text.slice(0, 60) || n.name : n.name;
  return (
    <div
      data-testid={`maker-node-${n.id}`} data-node-type={n.type} role="group" aria-roledescription={`${NODE_LABEL[n.type].toLowerCase()} layer`}
      aria-label={`${NODE_LABEL[n.type]}: ${name}${n.type === "layer" && n.referenceRole ? ", " + n.referenceRole : ""}`}
      tabIndex={0} inert={covered || undefined} onPointerDown={(e) => onNodeDown(e, n.id)}
      onDoubleClick={n.type === "text" && !n.locked ? (e) => (e.stopPropagation(), onEditText(n.id)) : undefined} data-dragged-out={out || undefined}
      style={{ ...(css as CSSProperties), cursor: n.locked ? "default" : n.type === "text" ? "text" : "grab", ...(out ? { visibility: "hidden" } : null) }}
    >
      {!out && <NodeBody node={n} />}
      {!out && !covered && n.visible !== false && n.type === "layer" && (n.referenceNote || n.referenceRole) && <ReferencePin node={n} zoom={zoom} open={openReference} />}
    </div>
  );
});

function NodeBody({ node: n }: { node: NativeNode }) {
  if (n.type === "text") return <>{n.text}</>;
  if (n.type !== "layer") return null;
  return n.mediaKind === "video"
    ? (n.visible === false ? null : <ScopedVideo src={layerSrc(n)} muted loop playsInline autoPlay preload="metadata" style={layerMediaCss(n) as CSSProperties} />)
    : <ScopedImg src={layerSrc(n)} alt="" draggable={false} style={layerMediaCss(n) as CSSProperties} />;
}

export function DragOutPreview({ ids, byId }: { ids: readonly string[]; byId: ReadonlyMap<string, FrameNode | NativeNode> }) {
  return <>{ids.map((id) => {
    const n = byId.get(id), f = n && n.type !== "frame" ? byId.get(n.parentId) : undefined;
    if (!n || n.type === "frame" || f?.type !== "frame") return null;
    return (
      <div key={id} data-testid={`maker-drag-preview-${id}`} aria-hidden className="pointer-events-none absolute" style={{ left: f.left - f.width / 2, top: f.top - f.height / 2, width: f.width, height: f.height }}>
        <div style={nodeCss(f, n).css as CSSProperties}><NodeBody node={n} /></div>
      </div>
    );
  })}</>;
}

function TextEditor({ frame, node, onCommit, onCancel }: { frame: FrameNode; node: TextNode; onCommit: FrameLayerProps["onCommitText"]; onCancel: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null), done = useRef(false), opened = useRef(node.text), { css } = nodeCss(frame, node);
  useLayoutEffect(() => { ref.current?.focus({ preventScroll: true }); ref.current?.select(); }, []);
  const grow = () => { if (ref.current) ref.current.style.height = `${Math.max(node.height, ref.current.scrollHeight)}px`; };
  useEffect(grow, []); // eslint-disable-line react-hooks/exhaustive-deps
  const commit = () => {
    if (done.current) return;
    done.current = true;
    const el = ref.current!;
    if (el.value === opened.current) return onCancel();
    if (onCommit(node.id, el.value, el.scrollHeight) === false) done.current = false;
  };
  return (
    <textarea
      ref={ref} data-testid={`maker-text-editor-${node.id}`} aria-label={`Edit text ${node.name}`} defaultValue={node.text}
      maxLength={TEXT_NODE_MAX} spellCheck={false} onInput={grow} onBlur={commit} onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") { e.preventDefault(); done.current = true; onCancel(); }
        else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(); }
      }}
      style={{ ...(css as CSSProperties), resize: "none", border: 0, padding: 0, margin: 0, background: "transparent", outline: "none", overflow: "hidden", caretColor: "rgb(var(--brand))", boxShadow: "0 0 0 1.5px rgb(var(--brand))" }}
    />
  );
}
