"use client";
/**
 * App screens on the canvas (A1, one entry in MAKER_OVERLAYS). In world space above the frames:
 * - flow arrows, derived from `linkTo` on every render (flow.ts), never stored;
 * - a link handle on a selected layer of a screen: drag it onto another screen of the same app to link the layer
 *   (a live dashed arrow follows the pointer, the screen under it lights up; Esc cancels);
 * - a Play chip above each app's first screen;
 * - the flow player when one is open (portaled to the page).
 * Chrome keeps a constant screen size at any zoom (sizes are divided by zoom). Only the handle and the chip take
 * pointer events, so frames and layers under the arrows stay selectable.
 */
import { LOCAL, setLink } from "@stash/doc";
import type { FrameNode, NativeNode } from "@stash/schema";
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { coarseHit } from "@/canvas/Handles";
import { frameDecor } from "@/maker-canvas/frame-decor";
import type { MakerOverlay } from "../types";
import { arrowPoints, flowLinks, pathOf, rectOf, screensOf, type Pt, type Rect } from "./flow";
import { FlowPlayer } from "./player";
import { appPlayer, usePlayView } from "./player-store";

const BRAND = "rgb(var(--brand))";
/** Idle arrows: the lighter brand tone reads on the dark canvas and on white screens. */
const ARROW = "rgb(var(--brand-2))";
/** Screen px. */
const HANDLE = 14;
const HANDLE_OFFSET = 20;
const STROKE = 2;
const HEAD = 9;

type Drag = { nodeId: string; makeId: string; fromFrameId: string; pointerId: number; at: Pt; target: string | null };

/** The arrow head at the end of a polyline whose last leg runs to the right (it always enters a left edge). */
function head(p: Pt, size: number): string {
  return `M${p.x} ${p.y} L${p.x - size} ${p.y - size * 0.55} L${p.x - size} ${p.y + size * 0.55} Z`;
}

/** The selected layer that can carry a link: exactly one native node on an app screen of a make with 2+ screens. */
function linkable(frames: readonly FrameNode[], childrenOf: ReadonlyMap<string, readonly NativeNode[]>, selected: ReadonlySet<string>) {
  if (selected.size !== 1) return null;
  const [id] = selected;
  for (const f of frames) {
    if (f.makeType !== "app-screen" || !f.makeId || f.locked) continue;
    const n = childrenOf.get(f.id)?.find((k) => k.id === id);
    if (!n) continue;
    if (n.locked || n.visible === false) return null;
    return screensOf(frames, f.makeId).length > 1 ? { node: n, frame: f } : null;
  }
  return null;
}

export const Overlay: MakerOverlay | null = function AppOverlay({ canvasId, doc, frames, childrenOf, selected, zoom }) {
  const px = 1 / Math.max(zoom, 0.01);
  const { links } = useMemo(() => flowLinks(frames, childrenOf), [frames, childrenOf]);
  const view = usePlayView();
  const anchor = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const pick = linkable(frames, childrenOf, selected);
  const starts = useMemo(() => {
    const seen = new Set<string>();
    const out: FrameNode[] = [];
    for (const f of frames) {
      if (f.makeType !== "app-screen" || !f.makeId || seen.has(f.makeId)) continue;
      seen.add(f.makeId);
      const s = screensOf(frames, f.makeId);
      if (s.length > 1) out.push(s[0]!);
    }
    return out;
  }, [frames]);

  // The player closes when its make loses every screen (FlowPlayer handles a deleted screen inside the make).
  const playing = view && view.canvasId === canvasId && frames.some((f) => f.makeId === view.makeId && f.makeType === "app-screen") ? view : null;

  // Esc cancels a link drag before the canvas sees it (it would clear the selection).
  useEffect(() => {
    if (!drag) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      e.preventDefault();
      setDrag(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [drag]);

  const toWorld = (e: { clientX: number; clientY: number }): Pt => {
    const r = anchor.current?.getBoundingClientRect();
    return { x: (e.clientX - (r?.left ?? 0)) * px, y: (e.clientY - (r?.top ?? 0)) * px };
  };
  const targetAt = (p: Pt, d: Pick<Drag, "makeId" | "fromFrameId">): string | null => {
    const slack = 12 * px;
    const hit = screensOf(frames, d.makeId).filter((f) => {
      if (f.id === d.fromFrameId) return false;
      const r = rectOf(f);
      return p.x >= r.l - slack && p.x <= r.r + slack && p.y >= r.t - slack && p.y <= r.b + slack;
    });
    return hit.at(-1)?.id ?? null;
  };

  const onHandleDown = (e: ReactPointerEvent) => {
    if (e.button !== 0 || !pick) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    setDrag({ nodeId: pick.node.id, makeId: pick.frame.makeId!, fromFrameId: pick.frame.id, pointerId: e.pointerId, at: toWorld(e), target: null });
  };
  const onHandleMove = (e: ReactPointerEvent) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.stopPropagation();
    const at = toWorld(e);
    setDrag({ ...drag, at, target: targetAt(at, drag) });
  };
  const onHandleUp = (e: ReactPointerEvent) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.stopPropagation();
    const target = targetAt(toWorld(e), drag);
    setDrag(null);
    if (!target) return;
    try {
      setLink(doc, drag.nodeId, target, LOCAL);
    } catch {
      /* The screen changed under the drag (deleted, locked, left the make): nothing to link. */
    }
  };

  const sel = (l: { nodeId: string; fromFrameId: string; toFrameId: string }) => selected.has(l.nodeId) || selected.has(l.fromFrameId) || selected.has(l.toFrameId);
  const dragNode = drag ? childrenOf.get(drag.fromFrameId)?.find((n) => n.id === drag.nodeId) : undefined;
  const dragFrom = drag ? frames.find((f) => f.id === drag.fromFrameId) : undefined;
  const dragTo = drag?.target ? frames.find((f) => f.id === drag.target) : undefined;
  let livePath: Pt[] | null = null;
  if (drag && dragNode && dragFrom) {
    const nr = rectOf(dragNode);
    livePath = dragTo ? arrowPoints(nr, rectOf(dragFrom), rectOf(dragTo)) : [{ x: nr.r, y: (nr.t + nr.b) / 2 }, drag.at];
  }

  return (
    <div data-testid="app-flow-overlay" className="pointer-events-none absolute top-0 left-0" style={{ width: 0, height: 0 }}>
      <div ref={anchor} className="absolute top-0 left-0 size-0" aria-hidden />
      <svg className="absolute top-0 left-0 overflow-visible" width={1} height={1} aria-hidden>
        {links.map((l) => {
          const on = sel(l) || drag?.nodeId === l.nodeId;
          return (
            <g key={l.nodeId} data-testid="app-flow-arrow" data-node-id={l.nodeId} data-from={l.fromFrameId} data-to={l.toFrameId} opacity={drag?.nodeId === l.nodeId ? 0.25 : 1}>
              <path d={pathOf(l.points)} fill="none" stroke="rgb(0 0 0 / 0.35)" strokeWidth={(on ? STROKE + 3 : STROKE + 2) * px} strokeLinejoin="round" strokeLinecap="round" />
              <path d={pathOf(l.points)} fill="none" stroke={on ? BRAND : ARROW} strokeWidth={(on ? STROKE + 1 : STROKE) * px} strokeLinejoin="round" strokeLinecap="round" />
              <circle cx={l.from.x} cy={l.from.y} r={(on ? 4 : 3) * px} fill={on ? BRAND : ARROW} />
              <path d={head(l.to, HEAD * px)} fill={on ? BRAND : ARROW} />
            </g>
          );
        })}
        {dragTo ? <LinkTarget frame={dragTo} px={px} /> : null}
        {livePath ? (
          <g data-testid="app-link-preview">
            <path d={pathOf(livePath)} fill="none" stroke={BRAND} strokeWidth={STROKE * px} strokeDasharray={`${6 * px} ${5 * px}`} strokeLinejoin="round" strokeLinecap="round" />
            {dragTo ? <path d={head(livePath.at(-1)!, HEAD * px)} fill={BRAND} /> : <circle cx={drag!.at.x} cy={drag!.at.y} r={4 * px} fill={BRAND} />}
          </g>
        ) : null}
      </svg>
      {dragTo ? (
        <div className="absolute size-0" style={{ left: rectOf(dragTo).l + 14 * px, top: rectOf(dragTo).t + 14 * px }}>
          <div
            data-testid="app-link-target-label"
            className="absolute top-0 left-0 origin-top-left rounded-full bg-[rgb(var(--brand))] px-2.5 py-1.5 text-[11px] leading-none font-medium whitespace-nowrap text-white shadow-lg"
            style={{ transform: `scale(${px})` }}
          >
            Link to {dragTo.name}
          </div>
        </div>
      ) : null}
      {pick ? <Handle pick={pick} px={px} linked={!!pick.node.linkTo} dragging={!!drag} onDown={onHandleDown} onMove={onHandleMove} onUp={onHandleUp} onCancel={() => setDrag(null)} /> : null}
      {starts.map((f) =>
        f.width * zoom >= 140 ? <PlayChip key={f.id} frame={f} px={px} onPlay={() => appPlayer.open({ canvasId, makeId: f.makeId!, startFrameId: f.id })} /> : null,
      )}
      {playing ? <FlowPlayer key={`${playing.makeId}:${playing.startFrameId}`} view={playing} frames={frames} childrenOf={childrenOf} /> : null}
    </div>
  );
};

function LinkTarget({ frame, px }: { frame: FrameNode; px: number }) {
  const r: Rect = rectOf(frame);
  const decor = frameDecor(frame);
  const pad = (decor?.bezel ?? 0) + 6 * px;
  return (
    <rect
      data-testid="app-link-target"
      data-frame-id={frame.id}
      x={r.l - pad}
      y={r.t - pad}
      width={r.r - r.l + pad * 2}
      height={r.b - r.t + pad * 2}
      rx={(decor?.radius ?? 0) + pad}
      fill="rgb(var(--brand) / 0.08)"
      stroke={BRAND}
      strokeWidth={2.5 * px}
    />
  );
}

function Handle({
  pick,
  px,
  linked,
  dragging,
  onDown,
  onMove,
  onUp,
  onCancel,
}: {
  pick: { node: NativeNode; frame: FrameNode };
  px: number;
  linked: boolean;
  dragging: boolean;
  onDown: (e: ReactPointerEvent) => void;
  onMove: (e: ReactPointerEvent) => void;
  onUp: (e: ReactPointerEvent) => void;
  onCancel: () => void;
}) {
  const r = rectOf(pick.node);
  const hit = coarseHit(HANDLE, px);
  const size = HANDLE * px;
  return (
    <div
      role="button"
      tabIndex={-1}
      data-testid="app-link-handle"
      data-node-id={pick.node.id}
      aria-label={linked ? "Drag to a screen to change this link" : "Drag to a screen to link this layer"}
      title={linked ? "Drag to a screen to change the link" : "Drag to a screen to link"}
      className={"pointer-events-auto absolute touch-none rounded-full " + (dragging ? "cursor-grabbing " : "cursor-grab ") + hit.className}
      style={{
        ...hit.style,
        left: r.r + HANDLE_OFFSET * px - size / 2,
        top: (r.t + r.b) / 2 - size / 2,
        width: size,
        height: size,
        background: linked ? BRAND : "rgb(var(--gray-950))",
        boxShadow: `0 0 0 ${2 * px}px ${BRAND}, 0 0 0 ${4 * px}px rgb(0 0 0 / 0.35)`,
      }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onCancel}
      onLostPointerCapture={(e) => dragging && e.buttons === 0 && onCancel()}
    >
      <svg viewBox="0 0 14 14" className="pointer-events-none size-full" aria-hidden>
        <path d="M4 7h6M8 4.5 10.5 7 8 9.5" fill="none" stroke={linked ? "white" : BRAND} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

function PlayChip({ frame, px, onPlay }: { frame: FrameNode; px: number; onPlay: () => void }) {
  const r = rectOf(frame);
  const bezel = frameDecor(frame)?.bezel ?? 0;
  return (
    <div className="absolute size-0" style={{ left: r.r, top: r.t - bezel - 6 * px }}>
      <button
        type="button"
        data-testid="app-play-chip"
        data-frame-id={frame.id}
        aria-label={`Play flow from ${frame.name}`}
        // A 44px touch hit box around the 22px chip (3z WARN 11).
        className="pointer-events-auto absolute right-0 bottom-0 inline-flex h-[22px] origin-bottom-right pointer-coarse:before:absolute pointer-coarse:before:-inset-x-2 pointer-coarse:before:-inset-y-[11px] pointer-coarse:before:content-[''] items-center gap-1 rounded-full bg-[#fdfdfd] pr-2.5 pl-2 text-[11px] leading-none font-medium whitespace-nowrap text-[#0e0e0e] hover:bg-[#fdfdfd]/85 focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none"
        style={{ transform: `scale(${px})` }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onPlay();
        }}
      >
        <svg viewBox="0 0 10 10" className="size-2.5" aria-hidden>
          <path d="M2.5 1.5v7l6-3.5z" fill="currentColor" />
        </svg>
        Play
      </button>
    </div>
  );
}
