"use client";
import type { NativeNode } from "@stash/schema";
import { Play } from "lucide-react";
import { animate, motion, useMotionValue, useReducedMotion, type MotionValue } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithRef, type FC, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { REDUCED, RISE } from "@/agent-ui/dock/motion";
import { fadeMask } from "@/canvas/useEdgeFade";
import { cn } from "@/lib/cn";
import { Row, Tooltip } from "@/ui";
import { shotTypeLabel } from "./labels";
import { formatS, type Shot } from "./model";
import { ShotPicture } from "./ShotPicture";

const THUMB_H = 48, THUMB_GAP = 8, DRAG_SLOP = 4, HOLD_MS = 260, EDGE = 28;
// Room at each end of the scroller for the outline of the first and last thumbnail (left-1 on the thumbnail).
const RIM = 4;
const MotionRow = motion.create(Row as FC<Omit<ComponentPropsWithRef<"button">, "title">>);
const moveId = (ids: readonly string[], id: string, to: number) => { const rest = ids.filter((x) => x !== id), at = Math.max(0, Math.min(rest.length, to)); return [...rest.slice(0, at), id, ...rest.slice(at)]; };
interface Drag { id: string; pointerId: number; touch: boolean; startX: number; startScroll: number; grab: number; mode: "press" | "drag" | "pan"; hold: ReturnType<typeof setTimeout> | null; clientX: number }

function Thumb({ shot, index, kids, width, slotX, dragX, dragging, current, playing, count, onPointerDown, onKeyDown }: {
  shot: Shot; index: number; kids: readonly NativeNode[]; width: number; slotX: number; dragX: MotionValue<number> | null;
  dragging: boolean; current: boolean; playing: boolean; count: number;
  onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>, id: string) => void; onKeyDown: (e: KeyboardEvent<HTMLButtonElement>, id: string) => void;
}) {
  const reduced = useReducedMotion() ?? false, x = useMotionValue(slotX), first = useRef(true), held = useRef<MotionValue<number> | null>(null);
  useEffect(() => {
    if (dragX) { held.current = dragX; return; }
    if (held.current) { x.jump(held.current.get()); held.current = null; }
    if (first.current) { first.current = false; x.jump(slotX); return; }
    const c = animate(x, slotX, reduced ? REDUCED : RISE);
    return () => c.stop();
  }, [slotX, dragX, reduced, x]);
  return (
    <Tooltip label={shot.caption || `Shot ${index + 1}`} muted={dragging}>
      <MotionRow
        role="option" aria-selected={current} data-testid={`sb-thumb-${index + 1}`} data-shot-id={shot.id} data-dragging={dragging || undefined}
        aria-label={`Shot ${index + 1} of ${count}: ${shotTypeLabel(shot.shotType)}, ${formatS(shot.durationS)}${shot.caption ? `, ${shot.caption}` : ""}`}
        onPointerDown={(e) => onPointerDown(e, shot.id)} onKeyDown={(e) => onKeyDown(e, shot.id)}
        className={cn("absolute top-0 left-1 block min-h-0 p-0 select-none actionable:hover:bg-transparent", dragging ? "z-10 cursor-grabbing" : "cursor-grab")}
        style={{ x: dragX ?? x, width, touchAction: "none" }}
        animate={{ scale: dragging ? 1.06 : 1, boxShadow: dragging ? "0 10px 24px rgba(0,0,0,0.55)" : "0 0 0 rgba(0,0,0,0)" }}
        transition={reduced ? REDUCED : RISE}
      >
        <ShotPicture frame={shot.frame} kids={kids} width={width} height={THUMB_H} className={cn("rounded-row", current ? "outline-2 outline-offset-1 outline-white" : "outline -outline-offset-1 outline-white/10")} />
        <span className="mt-1 flex items-center justify-between gap-1 px-0.5 text-xs leading-4 whitespace-nowrap tabular-nums">
          <span className={current ? "font-medium text-white" : "text-gray-300"}>{index + 1}</span>
          {playing
            ? <span data-testid="sb-thumb-playing" className="text-white"><Play aria-hidden className="size-3 fill-current" /><span className="sr-only">Playing</span></span>
            : <span className="text-muted-foreground">{formatS(shot.durationS)}</span>}
        </span>
      </MotionRow>
    </Tooltip>
  );
}

export function Strip({ shots, kids, current, playingId = null, onSelect, onReorder }: {
  shots: readonly Shot[]; kids: ReadonlyMap<string, NativeNode[]>; current: string | null; playingId?: string | null; onSelect: (id: string) => void; onReorder: (ids: string[]) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null), drag = useRef<Drag | null>(null), raf = useRef(0), dragX = useMotionValue(0);
  const [dragId, setDragId] = useState<string | null>(null), [preview, setPreview] = useState<string[] | null>(null), [edges, setEdges] = useState({ start: false, end: false });
  const first = shots[0]?.frame, w = Math.max(56, Math.min(86, Math.round(THUMB_H * (first ? first.width / first.height : 16 / 9)))), pitch = w + THUMB_GAP;
  const ids = shots.map((s) => s.id), order = preview ?? ids, innerW = shots.length * pitch - THUMB_GAP;

  const readEdges = () => { const el = scroller.current; if (el) setEdges({ start: el.scrollLeft > 1, end: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 }); };
  useLayoutEffect(readEdges, [shots.length, w]);
  useEffect(() => {
    const el = scroller.current, i = current ? ids.indexOf(current) : -1;
    if (!el || i < 0 || drag.current) return;
    const left = i * pitch, right = left + w + 2 * RIM;
    if (left < el.scrollLeft) el.scrollTo({ left: left - 8 }); else if (right > el.scrollLeft + el.clientWidth) el.scrollTo({ left: right - el.clientWidth + 8 });
  }, [current, ids.join(), pitch, w]); // eslint-disable-line react-hooks/exhaustive-deps

  const contentX = (cx: number) => cx - scroller.current!.getBoundingClientRect().left + scroller.current!.scrollLeft;
  const place = (d: Drag) => {
    const x = Math.max(0, Math.min(innerW - w, contentX(d.clientX) - d.grab));
    dragX.set(x);
    setPreview((p) => { const next = moveId(p ?? ids, d.id, Math.max(0, Math.min(shots.length - 1, Math.round(x / pitch)))); return p && next.join() === p.join() ? p : next; });
  };
  const edgeScroll = () => {
    const d = drag.current, el = scroller.current;
    if (!d || d.mode !== "drag" || !el) return;
    const r = el.getBoundingClientRect(), v = d.clientX < r.left + EDGE ? -6 : d.clientX > r.right - EDGE ? 6 : 0;
    if (v) { el.scrollLeft += v; place(d); readEdges(); }
    raf.current = requestAnimationFrame(edgeScroll);
  };
  const startDrag = (d: Drag) => { d.mode = "drag"; dragX.set(ids.indexOf(d.id) * pitch); setDragId(d.id); setPreview(ids); raf.current = requestAnimationFrame(edgeScroll); };
  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>, id: string) => {
    if (e.button !== 0 || drag.current || !scroller.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const d: Drag = { id, pointerId: e.pointerId, touch: e.pointerType === "touch", startX: e.clientX, startScroll: scroller.current.scrollLeft, grab: contentX(e.clientX) - ids.indexOf(id) * pitch, mode: "press", hold: null, clientX: e.clientX };
    if (d.touch) d.hold = setTimeout(() => drag.current === d && d.mode === "press" && startDrag(d), HOLD_MS);
    drag.current = d;
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    d.clientX = e.clientX;
    const dx = e.clientX - d.startX;
    if (d.mode === "press" && Math.abs(dx) > DRAG_SLOP) { if (d.touch) { if (d.hold) clearTimeout(d.hold); d.mode = "pan"; } else startDrag(d); }
    if (d.mode === "pan" && scroller.current) { scroller.current.scrollLeft = d.startScroll - dx; readEdges(); }
    if (d.mode === "drag") place(d);
  };
  const end = (commit: boolean) => {
    const d = drag.current;
    if (!d) return;
    if (d.hold) clearTimeout(d.hold);
    cancelAnimationFrame(raf.current); drag.current = null;
    if (d.mode === "press" && commit) onSelect(d.id);
    if (d.mode === "drag") { const next = preview ?? ids; setDragId(null); setPreview(null); if (commit && next.join() !== ids.join()) onReorder(next); onSelect(d.id); }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const i = ids.indexOf(id), dir = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (!dir) return;
    e.preventDefault();
    if (e.altKey) { const to = i + dir; if (to >= 0 && to < ids.length) onReorder(moveId(ids, id, to)); return; }
    const next = ids[i + dir];
    if (next) { onSelect(next); (scroller.current?.querySelector(`[data-shot-id="${next}"]`) as HTMLElement | null)?.focus(); }
  };

  return (
    <div className="relative min-w-0" data-testid="sb-strip">
      <div
        ref={scroller} role="listbox" aria-label="Shots" aria-orientation="horizontal"
        onScroll={readEdges} onPointerMove={onPointerMove} onPointerUp={() => end(true)} onPointerCancel={() => end(false)} onLostPointerCapture={() => drag.current && end(true)}
        className="-mx-1 overflow-x-auto overflow-y-hidden pt-1.5 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" style={fadeMask(edges)}
      >
        <div className="relative" style={{ width: innerW + 2 * RIM, height: THUMB_H + 22 }}>
          {/* Keep the DOM in saved order while dragging. Moving the held node makes the browser drop pointer capture. */}
          {shots.map((shot) => {
            const { id } = shot, at = Math.max(0, order.indexOf(id));
            return <Thumb key={id} shot={shot} index={at} kids={kids.get(id) ?? []} width={w} slotX={at * pitch} dragX={dragId === id ? dragX : null} dragging={dragId === id} current={current === id} playing={playingId === id} count={shots.length} onPointerDown={onPointerDown} onKeyDown={onKeyDown} />;
          })}
        </div>
      </div>
    </div>
  );
}
