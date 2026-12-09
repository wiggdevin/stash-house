"use client";
/**
 * The shot strip (S1): one thumbnail per shot in shot order, with its number and duration. Drag a thumbnail sideways
 * to reorder: the other shots make room on a spring while it moves, and one `setPages` lands on drop (one Cmd+Z).
 * Pointer events, not HTML drag and drop, so a mouse, a pen, a test driver and touch all work. Touch: hold to drag,
 * swipe to scroll. Keys: Left/Right pick a shot, Alt+Left/Right move it.
 */
import type { NativeNode } from "@stash/schema";
import { animate, motion, useMotionValue, useReducedMotion, type MotionValue } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { RISE, REDUCED } from "@/agent-ui/dock/motion";
import { cn } from "@/lib/cn";
import { focusRing } from "../clip/ui";
import { formatS, type Shot } from "./model";
import { ShotPicture } from "./ShotPicture";
import { shotTypeLabel } from "./labels";

export const THUMB_H = 48;
export const THUMB_GAP = 8;
const DRAG_SLOP = 4;
const HOLD_MS = 260;
const EDGE = 28;

/** Thumbnail width for a frame aspect (w/h): 48px high, 28..86px wide. */
export const thumbWidth = (aspect: number) => Math.max(28, Math.min(86, Math.round(THUMB_H * aspect)));

/** `ids` with `id` moved to index `to`. */
export function moveId(ids: readonly string[], id: string, to: number): string[] {
  const rest = ids.filter((x) => x !== id);
  const at = Math.max(0, Math.min(rest.length, to));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

interface Drag {
  id: string;
  pointerId: number;
  touch: boolean;
  startX: number;
  startScroll: number;
  /** Pointer x inside the thumbnail when it was grabbed. */
  grab: number;
  mode: "press" | "drag" | "pan";
  hold: ReturnType<typeof setTimeout> | null;
  clientX: number;
}

function Thumb({
  shot,
  index,
  kids,
  width,
  slotX,
  dragX,
  dragging,
  current,
  playing,
  count,
  onPointerDown,
  onKeyDown,
}: {
  shot: Shot;
  index: number;
  kids: readonly NativeNode[];
  width: number;
  slotX: number;
  dragX: MotionValue<number> | null;
  dragging: boolean;
  current: boolean;
  /** Under the playhead while the board plays (3z WARN 9): amber, apart from the edited shot's white outline. */
  playing: boolean;
  count: number;
  onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>, id: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>, id: string) => void;
}) {
  const reduced = useReducedMotion() ?? false;
  const x = useMotionValue(slotX);
  const first = useRef(true);
  const held = useRef<MotionValue<number> | null>(null);
  // Every shot not under the pointer springs to its slot; the dragged one follows the pointer (dragX) and, when it is
  // dropped, springs from where the pointer left it.
  useEffect(() => {
    if (dragX) {
      held.current = dragX;
      return;
    }
    if (held.current) {
      // jump, not set: a set from the old slot would hand the spring a huge velocity (it overshot 327px in QA).
      x.jump(held.current.get());
      held.current = null;
    }
    if (first.current) {
      first.current = false;
      x.jump(slotX);
      return;
    }
    const c = animate(x, slotX, reduced ? REDUCED : RISE);
    return () => c.stop();
  }, [slotX, dragX, reduced, x]);
  return (
    <motion.button
      type="button"
      role="option"
      aria-selected={current}
      aria-label={`Shot ${index + 1} of ${count}: ${shotTypeLabel(shot.shotType)}, ${formatS(shot.durationS)}${shot.caption ? `, ${shot.caption}` : ""}`}
      title={shot.caption || `Shot ${index + 1}`}
      data-testid={`sb-thumb-${index + 1}`}
      data-shot-id={shot.id}
      data-dragging={dragging || undefined}
      onPointerDown={(e) => onPointerDown(e, shot.id)}
      onKeyDown={(e) => onKeyDown(e, shot.id)}
      className={cn("absolute top-0 left-0 rounded-[10px] text-left select-none", focusRing, dragging ? "z-10 cursor-grabbing" : "cursor-grab")}
      style={{ x: dragX ?? x, width, touchAction: "none" }}
      animate={{ scale: dragging ? 1.06 : 1, boxShadow: dragging ? "0 10px 24px rgba(0,0,0,0.55)" : "0 0 0 rgba(0,0,0,0)" }}
      transition={reduced ? REDUCED : RISE}
    >
      <ShotPicture
        frame={shot.frame}
        kids={kids}
        width={width}
        height={THUMB_H}
        className="rounded-[10px]"
        style={{ outline: current ? "1.5px solid #fdfdfd" : "1px solid rgb(255 255 255 / 0.08)", outlineOffset: current ? 1 : -1 }}
      />
      <span className="mt-1 flex items-baseline justify-between gap-1 px-0.5 text-[11px] leading-4 tabular-nums">
        <span className={current ? "font-medium text-[#fdfdfd]" : "text-gray-300"}>{index + 1}</span>
        {playing ? (
          <span data-testid="sb-thumb-playing" className="font-medium text-amber-300">
            Playing
          </span>
        ) : (
          <span className="text-gray-500">{formatS(shot.durationS)}</span>
        )}
      </span>
    </motion.button>
  );
}

export function Strip({
  shots,
  kids,
  current,
  playingId = null,
  onSelect,
  onReorder,
}: {
  shots: readonly Shot[];
  kids: ReadonlyMap<string, NativeNode[]>;
  current: string | null;
  playingId?: string | null;
  onSelect: (id: string) => void;
  onReorder: (ids: string[]) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const dragX = useMotionValue(0);
  const [dragId, setDragId] = useState<string | null>(null);
  const [preview, setPreview] = useState<string[] | null>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const raf = useRef(0);

  const first = shots[0]?.frame;
  const w = thumbWidth(first ? first.width / first.height : 16 / 9);
  const pitch = w + THUMB_GAP;
  const ids = shots.map((s) => s.id);
  const order = preview ?? ids;
  const byId = new Map(shots.map((s) => [s.id, s]));
  const innerW = shots.length * pitch - THUMB_GAP;

  const readEdges = () => {
    const el = scroller.current;
    if (!el) return;
    setEdges({ left: el.scrollLeft > 1, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 });
  };
  useLayoutEffect(readEdges, [shots.length, w]);

  // Keep the current shot in view (a click on the scrub bar or the canvas can pick one off-screen).
  useEffect(() => {
    const el = scroller.current;
    const i = current ? ids.indexOf(current) : -1;
    if (!el || i < 0 || drag.current) return;
    const left = i * pitch,
      right = left + w;
    if (left < el.scrollLeft) el.scrollTo({ left: left - 8 });
    else if (right > el.scrollLeft + el.clientWidth) el.scrollTo({ left: right - el.clientWidth + 8 });
  }, [current, ids.join(), pitch, w]); // eslint-disable-line react-hooks/exhaustive-deps

  const contentX = (clientX: number) => {
    const el = scroller.current!;
    return clientX - el.getBoundingClientRect().left + el.scrollLeft;
  };
  const place = (d: Drag) => {
    const x = Math.max(0, Math.min(innerW - w, contentX(d.clientX) - d.grab));
    dragX.set(x);
    const to = Math.max(0, Math.min(shots.length - 1, Math.round(x / pitch)));
    setPreview((p) => {
      const next = moveId(p ?? ids, d.id, to);
      return p && next.join() === p.join() ? p : next;
    });
  };
  // While a shot is held near an edge, the strip scrolls under it.
  const edgeScroll = () => {
    const d = drag.current,
      el = scroller.current;
    if (!d || d.mode !== "drag" || !el) return;
    const r = el.getBoundingClientRect();
    const v = d.clientX < r.left + EDGE ? -6 : d.clientX > r.right - EDGE ? 6 : 0;
    if (v) {
      el.scrollLeft += v;
      place(d);
      readEdges();
    }
    raf.current = requestAnimationFrame(edgeScroll);
  };
  const startDrag = (d: Drag) => {
    d.mode = "drag";
    const i = ids.indexOf(d.id);
    dragX.set(i * pitch);
    setDragId(d.id);
    setPreview(ids);
    raf.current = requestAnimationFrame(edgeScroll);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>, id: string) => {
    if (e.button !== 0 || drag.current) return;
    const el = scroller.current;
    if (!el) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const i = ids.indexOf(id);
    const d: Drag = {
      id,
      pointerId: e.pointerId,
      touch: e.pointerType === "touch",
      startX: e.clientX,
      startScroll: el.scrollLeft,
      grab: contentX(e.clientX) - i * pitch,
      mode: "press",
      hold: null,
      clientX: e.clientX,
    };
    if (d.touch) d.hold = setTimeout(() => drag.current === d && d.mode === "press" && startDrag(d), HOLD_MS);
    drag.current = d;
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    d.clientX = e.clientX;
    const dx = e.clientX - d.startX;
    if (d.mode === "press" && Math.abs(dx) > DRAG_SLOP) {
      if (d.touch) {
        // A swipe before the hold: scroll the strip.
        if (d.hold) clearTimeout(d.hold);
        d.mode = "pan";
      } else startDrag(d);
    }
    if (d.mode === "pan" && scroller.current) {
      scroller.current.scrollLeft = d.startScroll - dx;
      readEdges();
    }
    if (d.mode === "drag") place(d);
  };
  const end = (commit: boolean) => {
    const d = drag.current;
    if (!d) return;
    if (d.hold) clearTimeout(d.hold);
    cancelAnimationFrame(raf.current);
    drag.current = null;
    if (d.mode === "press" && commit) onSelect(d.id);
    if (d.mode === "drag") {
      const next = preview ?? ids;
      // The held shot settles into its new slot on the same spring as the others.
      setDragId(null);
      setPreview(null);
      if (commit && next.join() !== ids.join()) onReorder(next);
      onSelect(d.id);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const i = ids.indexOf(id);
    const dir = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (!dir) return;
    e.preventDefault();
    if (e.altKey) {
      const to = i + dir;
      if (to >= 0 && to < ids.length) onReorder(moveId(ids, id, to));
      return;
    }
    const next = ids[i + dir];
    if (next) {
      onSelect(next);
      (scroller.current?.querySelector(`[data-shot-id="${next}"]`) as HTMLElement | null)?.focus();
    }
  };

  return (
    <div className="relative" data-testid="sb-strip">
      <div
        ref={scroller}
        role="listbox"
        aria-label="Shots"
        aria-orientation="horizontal"
        onScroll={readEdges}
        onPointerMove={onPointerMove}
        onPointerUp={() => end(true)}
        onPointerCancel={() => end(false)}
        onLostPointerCapture={() => drag.current && end(true)}
        className="overflow-x-auto overflow-y-hidden pt-1.5 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        style={{
          // Scroll edge fades, only where more shots sit past the edge.
          maskImage: `linear-gradient(to right, ${edges.left ? "transparent 0, #000 24px" : "#000 0"}, ${edges.right ? "#000 calc(100% - 24px), transparent 100%" : "#000 100%"})`,
        }}
      >
        <div className="relative" style={{ width: innerW, height: THUMB_H + 22 }}>
          {order.map((id, i) => {
            const shot = byId.get(id);
            if (!shot) return null;
            return (
              <Thumb
                key={id}
                shot={shot}
                index={i}
                kids={kids.get(id) ?? []}
                width={w}
                slotX={i * pitch}
                dragX={dragId === id ? dragX : null}
                dragging={dragId === id}
                current={current === id}
                playing={playingId === id}
                count={shots.length}
                onPointerDown={onPointerDown}
                onKeyDown={onKeyDown}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
