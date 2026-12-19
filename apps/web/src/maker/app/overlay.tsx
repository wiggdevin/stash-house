"use client";
import { LOCAL, setLink } from "@stash/doc";
import type { FrameNode, NativeNode } from "@stash/schema";
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { coarseHit } from "@/canvas/Handles";
import { frameDecor } from "@/maker-canvas/frame-decor";
import type { MakerOverlay } from "../types";
import { arrowPoints, flowLinks, pathOf, rectOf, screensOf, type Pt } from "./flow";
import { FlowPlayer } from "./player";
import { appPlayer, usePlayView } from "./player-store";

const BRAND = "rgb(var(--brand))", ARROW = "rgb(var(--brand-2))", HANDLE = 14, HANDLE_OFFSET = 20, STROKE = 2, HEAD = 9;
type Drag = { nodeId: string; makeId: string; fromFrameId: string; pointerId: number; at: Pt; target: string | null };
const head = (p: Pt, size: number) => `M${p.x} ${p.y} L${p.x - size} ${p.y - size * 0.55} L${p.x - size} ${p.y + size * 0.55} Z`;

function linkable(frames: readonly FrameNode[], childrenOf: ReadonlyMap<string, readonly NativeNode[]>, selected: ReadonlySet<string>) {
  if (selected.size !== 1) return null;
  const [id] = selected;
  for (const f of frames) {
    if (f.makeType !== "app-screen" || !f.makeId || f.locked) continue;
    const n = childrenOf.get(f.id)?.find((k) => k.id === id);
    if (n) return !n.locked && n.visible !== false && screensOf(frames, f.makeId).length > 1 ? { node: n, frame: f } : null;
  }
  return null;
}

export const Overlay: MakerOverlay | null = function AppOverlay({ canvasId, doc, frames, childrenOf, selected, zoom }) {
  const px = 1 / Math.max(zoom, 0.01);
  const { links } = useMemo(() => flowLinks(frames, childrenOf), [frames, childrenOf]);
  const view = usePlayView(), anchor = useRef<HTMLDivElement>(null), [drag, setDrag] = useState<Drag | null>(null);
  const pick = linkable(frames, childrenOf, selected);
  const starts = useMemo(() => {
    const seen = new Set<string>();
    return frames.flatMap((f) => {
      if (f.makeType !== "app-screen" || !f.makeId || seen.has(f.makeId)) return [];
      seen.add(f.makeId);
      const s = screensOf(frames, f.makeId);
      return s.length > 1 ? [s[0]!] : [];
    });
  }, [frames]);
  const playing = view?.canvasId === canvasId && frames.some((f) => f.makeId === view.makeId && f.makeType === "app-screen") ? view : null;

  useEffect(() => {
    if (!drag) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); setDrag(null); } };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [drag]);

  const toWorld = (e: { clientX: number; clientY: number }): Pt => {
    const r = anchor.current?.getBoundingClientRect();
    return { x: (e.clientX - (r?.left ?? 0)) * px, y: (e.clientY - (r?.top ?? 0)) * px };
  };
  const targetAt = (p: Pt, d: Pick<Drag, "makeId" | "fromFrameId">) => {
    const slack = 12 * px;
    return screensOf(frames, d.makeId).filter((f) => {
      if (f.id === d.fromFrameId) return false;
      const r = rectOf(f);
      return p.x >= r.l - slack && p.x <= r.r + slack && p.y >= r.t - slack && p.y <= r.b + slack;
    }).at(-1)?.id ?? null;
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
    if (target) try { setLink(doc, drag.nodeId, target, LOCAL); } catch { /* screen changed */ }
  };

  const dragNode = drag ? childrenOf.get(drag.fromFrameId)?.find((n) => n.id === drag.nodeId) : undefined;
  const dragFrom = drag ? frames.find((f) => f.id === drag.fromFrameId) : undefined;
  const dragTo = drag?.target ? frames.find((f) => f.id === drag.target) : undefined;
  const livePath = drag && dragNode && dragFrom
    ? dragTo ? arrowPoints(rectOf(dragNode), rectOf(dragFrom), rectOf(dragTo)) : [{ x: rectOf(dragNode).r, y: (rectOf(dragNode).t + rectOf(dragNode).b) / 2 }, drag.at]
    : null;
  const toRect = dragTo ? rectOf(dragTo) : null, toDecor = dragTo ? frameDecor(dragTo) : null, toPad = (toDecor?.bezel ?? 0) + 6 * px;
  const hit = pick ? coarseHit(HANDLE, px) : null, handleR = pick ? rectOf(pick.node) : null, handleSize = HANDLE * px, linked = !!pick?.node.linkTo;

  return (
    <div data-testid="app-flow-overlay" className="pointer-events-none absolute top-0 left-0" style={{ width: 0, height: 0 }}>
      <div ref={anchor} className="absolute top-0 left-0 size-0" aria-hidden />
      <svg className="absolute top-0 left-0 overflow-visible" width={1} height={1} aria-hidden>
        {links.map((l) => {
          const on = selected.has(l.nodeId) || selected.has(l.fromFrameId) || selected.has(l.toFrameId) || drag?.nodeId === l.nodeId, color = on ? BRAND : ARROW;
          return (
            <g key={l.nodeId} data-testid="app-flow-arrow" data-node-id={l.nodeId} data-from={l.fromFrameId} data-to={l.toFrameId} opacity={drag?.nodeId === l.nodeId ? 0.25 : 1}>
              <path d={pathOf(l.points)} fill="none" stroke="rgb(0 0 0 / 0.35)" strokeWidth={(on ? STROKE + 3 : STROKE + 2) * px} strokeLinejoin="round" strokeLinecap="round" />
              <path d={pathOf(l.points)} fill="none" stroke={color} strokeWidth={(on ? STROKE + 1 : STROKE) * px} strokeLinejoin="round" strokeLinecap="round" />
              <circle cx={l.from.x} cy={l.from.y} r={(on ? 4 : 3) * px} fill={color} />
              <path d={head(l.to, HEAD * px)} fill={color} />
            </g>
          );
        })}
        {dragTo && toRect && <rect data-testid="app-link-target" data-frame-id={dragTo.id} x={toRect.l - toPad} y={toRect.t - toPad} width={toRect.r - toRect.l + toPad * 2} height={toRect.b - toRect.t + toPad * 2} rx={(toDecor?.radius ?? 0) + toPad} fill="rgb(var(--brand) / 0.08)" stroke={BRAND} strokeWidth={2.5 * px} />}
        {livePath && (
          <g data-testid="app-link-preview">
            <path d={pathOf(livePath)} fill="none" stroke={BRAND} strokeWidth={STROKE * px} strokeDasharray={`${6 * px} ${5 * px}`} strokeLinejoin="round" strokeLinecap="round" />
            {dragTo ? <path d={head(livePath.at(-1)!, HEAD * px)} fill={BRAND} /> : <circle cx={drag!.at.x} cy={drag!.at.y} r={4 * px} fill={BRAND} />}
          </g>
        )}
      </svg>
      {dragTo && toRect && (
        <div className="absolute size-0" style={{ left: toRect.l + 14 * px, top: toRect.t + 14 * px }}>
          <div data-testid="app-link-target-label" className="absolute top-0 left-0 origin-top-left rounded-full bg-[rgb(var(--brand))] px-2.5 py-1.5 text-[11px] leading-none font-medium whitespace-nowrap text-white shadow-lg" style={{ transform: `scale(${px})` }}>Link to {dragTo.name}</div>
        </div>
      )}
      {pick && handleR && hit && (
        <div
          role="button" tabIndex={-1} data-testid="app-link-handle" data-node-id={pick.node.id}
          aria-label={linked ? "Drag to a screen to change this link" : "Drag to a screen to link this layer"}
          title={linked ? "Drag to a screen to change the link" : "Drag to a screen to link"}
          className={`pointer-events-auto absolute touch-none rounded-full ${drag ? "cursor-grabbing " : "cursor-grab "}${hit.className}`}
          style={{ ...hit.style, left: handleR.r + HANDLE_OFFSET * px - handleSize / 2, top: (handleR.t + handleR.b) / 2 - handleSize / 2, width: handleSize, height: handleSize, background: linked ? BRAND : "rgb(var(--gray-950))", boxShadow: `0 0 0 ${2 * px}px ${BRAND}, 0 0 0 ${4 * px}px rgb(0 0 0 / 0.35)` }}
          onPointerDown={onHandleDown} onPointerMove={onHandleMove} onPointerUp={onHandleUp} onPointerCancel={() => setDrag(null)}
          onLostPointerCapture={(e) => drag && e.buttons === 0 && setDrag(null)}
        >
          <svg viewBox="0 0 14 14" className="pointer-events-none size-full" aria-hidden><path d="M4 7h6M8 4.5 10.5 7 8 9.5" fill="none" stroke={linked ? "white" : BRAND} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </div>
      )}
      {starts.map((f) => f.width * zoom >= 140 && (
        <div key={f.id} className="absolute size-0" style={{ left: rectOf(f).r, top: rectOf(f).t - (frameDecor(f)?.bezel ?? 0) - 6 * px }}>
          <button
            type="button" data-testid="app-play-chip" data-frame-id={f.id} aria-label={`Play flow from ${f.name}`}
            className="pointer-events-auto absolute right-0 bottom-0 inline-flex h-[22px] origin-bottom-right pointer-coarse:before:absolute pointer-coarse:before:-inset-x-2 pointer-coarse:before:-inset-y-[11px] pointer-coarse:before:content-[''] items-center gap-1 rounded-full bg-[#fdfdfd] pr-2.5 pl-2 text-[11px] leading-none font-medium whitespace-nowrap text-[#0e0e0e] hover:bg-[#fdfdfd]/85 focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none"
            style={{ transform: `scale(${px})` }} onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); appPlayer.open({ canvasId, makeId: f.makeId!, startFrameId: f.id }); }}
          >
            <svg viewBox="0 0 10 10" className="size-2.5" aria-hidden><path d="M2.5 1.5v7l6-3.5z" fill="currentColor" /></svg>Play
          </button>
        </div>
      ))}
      {playing && <FlowPlayer key={`${playing.makeId}:${playing.startFrameId}`} view={playing} frames={frames} childrenOf={childrenOf} />}
    </div>
  );
};
