"use client";
import { ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
/**
 * Frames and their layers on the canvas world (Maker-A). Every layer draws through nodeCss, the same function the
 * export page uses, so the canvas matches the PNG. A frame clips its layers; selection outlines and handles sit in
 * an unclipped overlay so they stay visible at the frame edge. Chrome (frame names, handles) keeps a constant
 * screen size at any zoom.
 */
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

export const NODE_LABEL: Record<NativeNode["type"], string> = {
  text: "Text",
  layer: "Layer",
  shape: "Shape",
  swatch: "Swatch",
};

export interface FrameLayerProps {
  /** The canvas these frames belong to: a site build is drawn only in its make's own canvas and frame. */
  canvasId?: string;
  frames: FrameNode[];
  childrenOf: Map<string, NativeNode[]>;
  selected: ReadonlySet<string>;
  zoom: number;
  /** World rect in view; frames outside it are not mounted. */
  view: { left: number; top: number; right: number; bottom: number };
  editingId: string | null;
  /** The frame a tray drag would drop into (layer mode). */
  dropTargetId: string | null;
  /** Layers drawn by DragOutPreview while dragged out of their frame: their own copy draws nothing meanwhile. */
  draggedOut?: ReadonlySet<string>;
  guides: Guide[];
  /** False while a group selection owns the handles (review 1z W12): no frame or layer shows its own. */
  handles?: boolean;
  onNodeDown: (e: ReactPointerEvent, id: string) => void;
  onResizeDown: (e: ReactPointerEvent, id: string, handle?: ResizeHandle) => void;
  openReference?: (id: string) => void;
  onEditText: (id: string) => void;
  /** Returns false when the host refused the write: the editor then stays open and keeps the draft. */
  onCommitText: (id: string, text: string, measuredHeight: number) => boolean | void;
  onCancelEdit: () => void;
}

export function FrameLayer(p: FrameLayerProps) {
  // A page view's owner lookup (S3a-2a): every frame of this canvas, culled or not. Only views receive it, so other
  // frames keep their memo when a frame moves.
  const byId = useMemo(() => new Map(p.frames.map((f) => [f.id, f])), [p.frames]);
  const ownerOf = useCallback((id: string) => byId.get(id), [byId]);
  // W1-B2 fix batch 1: the canvas's open frame jobs, read once, so their busy marks show after a reload.
  useCanvasJobs(p.canvasId);
  const margin = 200 / Math.max(p.zoom, 0.01);
  const inView = (f: FrameNode) =>
    f.left + f.width / 2 > p.view.left - margin &&
    f.left - f.width / 2 < p.view.right + margin &&
    f.top + f.height / 2 > p.view.top - margin &&
    f.top - f.height / 2 < p.view.bottom + margin;
  // The frame holding the open text editor stays mounted out of view: unmounting would drop the draft (audit 2026-12-15).
  const editingFrame = p.editingId ? [...p.childrenOf].find(([, kids]) => kids.some((k) => k.id === p.editingId))?.[0] : undefined;
  return (
    <>
      {p.frames.filter((f) => inView(f) || f.id === editingFrame).map((f) => (
        <FrameView
          key={f.id}
          frame={f}
          canvasId={p.canvasId}
          kids={p.childrenOf.get(f.id) ?? EMPTY}
          ownerOf={isSitePageView(f) ? ownerOf : NO_OWNER}
          selected={p.selected}
          zoom={p.zoom}
          editingId={p.editingId}
          dropTarget={p.dropTargetId === f.id}
          draggedOut={p.draggedOut ?? NO_IDS}
          guides={p.guides}
          handles={p.handles ?? true}
          onNodeDown={p.onNodeDown}
          onResizeDown={p.onResizeDown}
          openReference={p.openReference}
          onEditText={p.onEditText}
          onCommitText={p.onCommitText}
          onCancelEdit={p.onCancelEdit}
        />
      ))}
    </>
  );
}
const EMPTY: NativeNode[] = [];
const NO_OWNER = (): FrameNode | undefined => undefined;
const NO_IDS: ReadonlySet<string> = new Set();

type FrameViewProps = Omit<FrameLayerProps, "frames" | "childrenOf" | "view" | "dropTargetId"> & {
  frame: FrameNode;
  kids: NativeNode[];
  dropTarget: boolean;
  ownerOf: (frameId: string) => FrameNode | undefined;
};

const FrameView = memo(function FrameView({
  frame: f,
  canvasId,
  kids,
  ownerOf,
  selected,
  zoom,
  editingId,
  dropTarget,
  draggedOut,
  guides,
  handles,
  onNodeDown,
  onResizeDown,
  openReference,
  onEditText,
  onCommitText,
  onCancelEdit,
}: FrameViewProps) {
  const frameSelected = selected.has(f.id);
  const childSelected = kids.some((k) => selected.has(k.id));
  const label = `${f.name} · ${Math.round(f.width)} × ${Math.round(f.height)}`;
  const px = 1 / zoom;
  const decor = frameDecor(f);
  // The site bar sits on the right of this label row (S2a): the name truncates before it, and when the bar leaves
  // less than 24 px of text room (low zoom) the label hides rather than run under the bar.
  const barRoom = useFrameBarWidth(f.id);
  const labelHidden = barRoom > 0 && f.width * zoom - (barRoom + 8) < 24;
  // An unlocked site frame shows the start card (maker/site/overlay.tsx, S2a) in place of the drop hint; Google mode
  // mounts no site overlay (review W13), so the hint stays there.
  const ownChat = useAgentCapabilities().authorityKey === null;
  // W1-B2: a generation for this frame is open (page state from the job, not a node: nothing is written to the doc).
  const busy = useFrameBusy(f.id);
  const working = useFrameWorking(canvasId, f.id);
  const siteCard = f.makeType === "site" && !f.locked && ownChat;
  const layers = (covered: boolean) =>
    kids.map((n) =>
      editingId === n.id && n.type === "text" ? (
        <TextEditor key={n.id} frame={f} node={n} onCommit={onCommitText} onCancel={onCancelEdit} />
      ) : (
        <NativeView key={n.id} frame={f} node={n} zoom={zoom} openReference={openReference} covered={covered} out={draggedOut?.has(n.id)} onNodeDown={onNodeDown} onEditText={onEditText} />
      ),
    );
  // An empty storyboard shot shows its caption, type, camera and length on its face instead (W1-A), selected or not.
  const face = !kids.length && f.makeType === "storyboard" ? shotFaceLevel(f, zoom) : null;
  const hint = face ? (
    face === "none" ? null : <ShotFace frame={f} level={face} />
  ) : !kids.length && frameSelected && !siteCard && !isSitePageView(f) ? (
      <p
        data-testid={`maker-frame-empty-${f.id}`}
        className="pointer-events-none absolute inset-0 grid place-items-center p-4 text-center text-muted-foreground"
        style={{ fontSize: 13 * px }}
      >
        Drop library items here, or add text and shapes from the toolbar.
      </p>
    ) : null;
  return (
    <div
      data-testid={`maker-frame-${f.id}`}
      data-make-type={f.makeType}
      data-selected={frameSelected || undefined}
      role="group"
      aria-roledescription="frame"
      aria-label={`Frame ${f.name}, ${Math.round(f.width)} by ${Math.round(f.height)}`}
      tabIndex={0}
      onPointerDown={(e) => onNodeDown(e, f.id)}
      className={`${f.locked ? "group/lock " : ""}absolute select-none focus-visible:outline-none`}
      style={{
        left: f.left - f.width / 2,
        top: f.top - f.height / 2,
        width: f.width,
        height: f.height,
        cursor: f.locked ? "default" : "grab",
        visibility: f.visible === false ? "hidden" : undefined,
      }}
    >
      <div
        data-testid={`maker-frame-label-${f.id}`}
        aria-hidden
        className={
          "absolute bottom-full left-0 truncate pb-1.5 text-[11px] leading-none whitespace-nowrap " +
          // At low zoom the extra grab area would cover the bottom edge of the frame above.
          (zoom >= 0.5 && (f.makeType === "motion" || f.makeType === "ad") ? "pt-[15px] pointer-coarse:pt-[27px] " : "") +
          (frameSelected ? "text-white" : "text-muted-foreground")
        }
        style={{
          // The box itself ends before the bar: overflow clips at the padding edge, so a right padding let the
          // size text run under a compact bar (fix batch W7).
          width: barRoom && !labelHidden ? f.width * zoom - (barRoom + 8) : f.width * zoom,
          visibility: labelHidden ? "hidden" : undefined,
          transform: `scale(${px})`,
          transformOrigin: "bottom left",
        }}
      >
        <span className="font-medium">{f.name}</span>
        <span className="ml-1.5 tabular-nums opacity-70">
          {Math.round(f.width)} × {Math.round(f.height)}
        </span>
      </div>
      {decor?.bezel ? (
        <div
          data-testid={`maker-frame-bezel-${f.id}`}
          aria-hidden
          className="pointer-events-none absolute"
          style={{ inset: -decor.bezel, borderRadius: decor.radius + decor.bezel, background: "#0b0b0c", boxShadow: "0 0 0 1px rgb(var(--gray-800) / 0.8)" }}
        />
      ) : null}
      <div
        data-testid={`maker-frame-clip-${f.id}`}
        className="relative size-full overflow-hidden"
        style={{
          background: f.background ?? NO_FILL_CANVAS,
          boxShadow: "0 0 0 1px rgb(var(--gray-800) / 0.6)",
          borderRadius: decor?.radius,
        }}
      >
        {f.makeType === "site" && f.makeId && f.visible !== false && kids.length ? (
          <CoverableKids frameId={f.id} makeId={f.makeId}>
            {layers}
          </CoverableKids>
        ) : (
          layers(false)
        )}
        {f.makeType === "site" && (f.makeId || isSitePageView(f)) && f.visible !== false ? (
          <FrameSiteBuild frame={f} makeId={f.makeId} canvasId={canvasId} source={kids.length > 0} px={px} fallback={hint} ownerOf={ownerOf} />
        ) : (
          hint
        )}
        {busy || working ? (
          <span
            data-testid={`maker-frame-busy-${f.id}`}
            role="status"
            className="pointer-events-none absolute top-2 right-2 inline-flex items-center gap-1 rounded-full bg-black/70 px-2 py-0.5 text-[11px] whitespace-nowrap text-white"
            style={{ transform: `scale(${px})`, transformOrigin: "top right" }}
          >
            <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
            {working ? "Working" : "Generating"}
          </span>
        ) : null}
      </div>
      {/* Unclipped overlay: outlines, handles, guides and the drop highlight. */}
      <div className="pointer-events-none absolute inset-0" aria-hidden={!frameSelected && !childSelected}>
        {frameSelected || dropTarget ? (
          <div
            className="absolute inset-0"
            style={{
              boxShadow: `0 0 0 ${(dropTarget ? 3 : 2) * px}px rgb(var(--brand))`,
              borderRadius: decor?.radius,
            }}
          />
        ) : null}
        {frameSelected && decor
          ? (["safeTop", "safeBottom"] as const)
              .filter((k) => decor[k] > 0)
              .map((k) => (
                <div
                  key={k}
                  data-testid={`maker-frame-safe-${k === "safeTop" ? "top" : "bottom"}-${f.id}`}
                  className="absolute right-0 left-0"
                  style={{ [k === "safeTop" ? "top" : "bottom"]: decor[k], borderTop: `${px}px dashed rgb(var(--brand) / 0.6)` }}
                />
              ))
          : null}
        {dropTarget ? (
          <span
            className="absolute top-2 left-2 rounded-full bg-[rgb(var(--brand))] px-2 py-0.5 text-[11px] text-white"
            style={{ transform: `scale(${px})`, transformOrigin: "top left" }}
          >
            Drop as layer
          </span>
        ) : null}
        {kids
          .filter((k) => selected.has(k.id))
          .map((k) => {
            const b = frameLocalBox(f, k);
            return (
              <div
                key={k.id}
                className="absolute"
                style={{
                  left: b.left,
                  top: b.top,
                  width: b.width,
                  height: b.height,
                  boxShadow: `0 0 0 ${1.5 * px}px rgb(var(--brand))`,
                }}
              >
                {handles && !k.locked && editingId !== k.id ? (
                  <Handle id={k.id} label={`Resize ${NODE_LABEL[k.type]} ${k.name}`} px={px} onResizeDown={onResizeDown} />
                ) : null}
              </div>
            );
          })}
        {f.locked ? <LockMark testId={`maker-frame-lock-mark-${f.id}`} zoom={zoom} shown={frameSelected} /> : null}
        {handles && frameSelected && !f.locked ? (
          // Eight handles, as on canvas items (canvas audit #4); the south-east one keeps the old test id and the keyboard.
          <div className="pointer-events-auto">
            <Handles
              zoom={zoom}
              label={`Resize frame ${f.name}`}
              testId={(h) => (h === "se" ? `maker-resize-${f.id}` : `maker-resize-${f.id}-${h}`)}
              onDown={(e, h) => onResizeDown(e, f.id, h)}
            />
          </div>
        ) : null}
        {childSelected
          ? guides.map((g, i) => (
              <div
                key={i}
                data-testid="maker-guide"
                className="absolute bg-[rgb(var(--like))]"
                style={
                  g.axis === "x"
                    ? {
                        left: g.at - (f.left - f.width / 2),
                        top: 0,
                        width: px,
                        height: f.height,
                      }
                    : {
                        top: g.at - (f.top - f.height / 2),
                        left: 0,
                        height: px,
                        width: f.width,
                      }
                }
              />
            ))
          : null}
      </div>
    </div>
  );
});

/**
 * The layers of a built site source frame (review W5). In Built view the build is drawn over them, so they leave the
 * tab order and the accessibility tree (inert) until Source brings them back; the document does not change.
 */
function CoverableKids({ frameId, makeId, children }: { frameId: string; makeId: string; children: (covered: boolean) => ReactNode }) {
  return children(useBuiltCover(frameId, makeId, true));
}

function Handle({ id, label, px, onResizeDown }: { id: string; label: string; px: number; onResizeDown: (e: ReactPointerEvent, id: string) => void }) {
  const s = 12 * px;
  const coarse = coarseHit(12, px);
  return (
    <button
      type="button"
      data-testid={`maker-resize-${id}`}
      aria-label={label}
      onPointerDown={(e) => onResizeDown(e, id)}
      className={"pointer-events-auto absolute cursor-nwse-resize rounded-sm border-white bg-[rgb(var(--brand))] " + coarse.className}
      style={{
        ...coarse.style,
        width: s,
        height: s,
        right: -s / 2,
        bottom: -s / 2,
        borderWidth: px,
      }}
    />
  );
}

const NativeView = memo(function NativeView({
  frame,
  node: n,
  zoom,
  covered = false,
  out = false,
  onNodeDown,
  openReference,
  onEditText,
}: {
  frame: FrameNode;
  node: NativeNode;
  zoom: number;
  /** Under a drawn site build (W5): out of the tab order and the accessibility tree. */
  covered?: boolean;
  /** Drawn by the drag preview instead (review NIT): hidden, and its media unmounted, so nothing draws or plays twice. */
  out?: boolean;
  onNodeDown: FrameLayerProps["onNodeDown"];
  openReference?: (id: string) => void;
  onEditText: (id: string) => void;
}) {
  const { css } = nodeCss(frame, n);
  const name = n.type === "text" ? n.text.slice(0, 60) || n.name : n.name;
  return (
    <div
      data-testid={`maker-node-${n.id}`}
      data-node-type={n.type}
      role="group"
      aria-roledescription={`${NODE_LABEL[n.type].toLowerCase()} layer`}
      aria-label={`${NODE_LABEL[n.type]}: ${name}${n.type === "layer" && n.referenceRole ? ", " + n.referenceRole : ""}`}
      tabIndex={0}
      inert={covered || undefined}
      // A locked layer takes the press too: it selects (so the inspector can unlock it) and the host moves nothing,
      // where a press passing through to the frame used to drag the whole frame (N4, UX baseline row 15).
      onPointerDown={(e) => onNodeDown(e, n.id)}
      onDoubleClick={n.type === "text" && !n.locked ? (e) => (e.stopPropagation(), onEditText(n.id)) : undefined}
      data-dragged-out={out || undefined}
      style={{
        ...(css as CSSProperties),
        cursor: n.locked ? "default" : n.type === "text" ? "text" : "grab",
        ...(out ? { visibility: "hidden" } : null),
      }}
    >
      {out ? null : <NodeBody node={n} />}
      {!out && !covered && n.visible !== false && n.type === "layer" && (n.referenceNote || n.referenceRole) && (
        <ReferencePin node={n} zoom={zoom} open={openReference} />
      )}
    </div>
  );
});

/** What a native node draws inside its box: its text, or its image or video. */
function NodeBody({ node: n }: { node: NativeNode }) {
  if (n.type === "text") return <>{n.text}</>;
  if (n.type !== "layer") return null;
  return n.mediaKind === "video" ? (
    // A hidden layer does not mount its video, so it neither loads nor plays (audit 2026-12-09).
    n.visible === false ? null : <ScopedVideo src={layerSrc(n)} muted loop playsInline autoPlay preload="metadata" style={layerMediaCss(n) as CSSProperties} />
  ) : (
    // eslint-disable-next-line @next/next/no-img-element
    <ScopedImg src={layerSrc(n)} alt="" draggable={false} style={layerMediaCss(n) as CSSProperties} />
  );
}

/**
 * Layers being dragged out of their own frame (review W6): drawn again over the canvas without the frame's clip, so
 * they stay visible all the way to the release. Local only: it writes nothing, takes no pointer, and never changes
 * the frame's own overflow.
 */
export function DragOutPreview({ ids, byId }: { ids: readonly string[]; byId: ReadonlyMap<string, FrameNode | NativeNode> }) {
  return (
    <>
      {ids.map((id) => {
        const n = byId.get(id);
        const f = n && n.type !== "frame" ? byId.get(n.parentId) : undefined;
        if (!n || n.type === "frame" || f?.type !== "frame") return null;
        return (
          <div
            key={id}
            data-testid={`maker-drag-preview-${id}`}
            aria-hidden
            className="pointer-events-none absolute"
            style={{ left: f.left - f.width / 2, top: f.top - f.height / 2, width: f.width, height: f.height }}
          >
            <div style={nodeCss(f, n).css as CSSProperties}>
              <NodeBody node={n} />
            </div>
          </div>
        );
      })}
    </>
  );
}

/** In-place text editing: same box and type as the node; commit on blur or Cmd/Ctrl+Enter, Escape cancels. */
function TextEditor({
  frame,
  node,
  onCommit,
  onCancel,
}: {
  frame: FrameNode;
  node: TextNode;
  onCommit: FrameLayerProps["onCommitText"];
  onCancel: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const done = useRef(false);
  /** The text when editing began: a blur with no typing must not write it back over a peer's newer edit (audit #73). */
  const opened = useRef(node.text);
  const { css } = nodeCss(frame, node);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.select();
  }, []);
  const grow = () => {
    const el = ref.current;
    if (el) el.style.height = `${Math.max(node.height, el.scrollHeight)}px`;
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
    <textarea
      ref={ref}
      data-testid={`maker-text-editor-${node.id}`}
      aria-label={`Edit text ${node.name}`}
      defaultValue={node.text}
      maxLength={TEXT_NODE_MAX}
      spellCheck={false}
      onInput={grow}
      onBlur={commit}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") {
          e.preventDefault();
          done.current = true;
          onCancel();
        } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          commit();
        }
      }}
      style={{
        ...(css as CSSProperties),
        resize: "none",
        border: 0,
        padding: 0,
        margin: 0,
        background: "transparent",
        outline: "none",
        overflow: "hidden",
        caretColor: "rgb(var(--brand))",
        boxShadow: "0 0 0 1.5px rgb(var(--brand))",
      }}
    />
  );
}
