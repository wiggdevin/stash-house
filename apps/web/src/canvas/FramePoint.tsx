import { Crosshair } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import type { FrameNode } from "@stash/schema";
import type { Doc } from "yjs";
import { usePlayerView } from "@/maker/motion/player";
import { boxAt, canPoint, markLabel, pointAt, pointProblem, type MarkBox, type PointMark } from "./point-mark";
import { screenToWorld, type Rect, type Viewport } from "./viewport";

export interface PointControl {
  armed: boolean;
  mark?: PointMark;
  arm: () => void;
  clear: () => void;
  check: () => string | null;
}

type PointState = { frameId: string; mark?: PointMark };

export function useFramePoint(canvasId: string, doc: Doc | null, selected: FrameNode | undefined, view: Rect) {
  const [state, set] = useState<PointState | null>(null);
  const cancelDrag = useRef<(() => void) | null>(null);
  const preview = usePlayerView();
  const atRest = preview?.canvasId !== canvasId || preview.frameId !== selected?.id;
  const frame = canPoint(selected) && atRest ? selected : null;
  const visible = frame && frame.left + frame.width / 2 > view.left && frame.left - frame.width / 2 < view.right &&
    frame.top + frame.height / 2 > view.top && frame.top - frame.height / 2 < view.bottom;
  const armed = !!state && !state.mark;
  const current = useRef({ state, frame, doc });
  current.current = { state, frame, doc };
  useEffect(() => set(null), [canvasId, doc]);
  useEffect(() => {
    if (armed && frame?.id !== state.frameId) set(null);
  }, [armed, frame, state]);
  const clear = () => set(now => now === state ? null : now);
  useEffect(() => {
    if (!state) return;
    const cancel = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (!armed && (e.defaultPrevented || (e.target instanceof Element &&
        e.target.closest('dialog, [role="dialog"], [role="alertdialog"], [role="menu"], [popover]')))) return;
      e.preventDefault();
      if (armed) e.stopPropagation();
      if (armed && cancelDrag.current) return cancelDrag.current();
      set(null);
    };
    window.addEventListener("keydown", cancel, armed);
    return () => window.removeEventListener("keydown", cancel, armed);
  }, [state, armed]);

  const control: PointControl | undefined = state || visible ? {
    armed, mark: state?.mark, clear,
    arm: () => frame && set({ frameId: frame.id }),
    check: () => {
      const live = current.current;
      if (live.state !== state || live.doc !== doc) return "The mark changed. Check your message and send again.";
      if (armed) return "Tap or drag on the frame, or cancel Point.";
      if (!state?.mark || !doc) return null;
      return pointProblem(doc, live.frame ? [live.frame.id] : [], state.mark);
    },
  } : undefined;

  const target = frame && state?.frameId === frame.id && (!state.mark ||
    (state.mark.width === frame.width && state.mark.height === frame.height)) ? frame : null;
  return { control, target, cancelDrag, place: (area: MarkBox | { x: number; y: number }) => {
    if (!doc || !target || !armed) return;
    const mark = "w" in area ? boxAt(doc, target, area) : pointAt(doc, target, area.x, area.y);
    if (mark) set({ frameId: target.id, mark });
  } };
}

/** Round the two edges independently. A horizontal or vertical drag still covers one pixel. */
function span(a: number, b: number, size: number) {
  const limit = Math.floor(size);
  const start = Math.max(0, Math.min(limit - 1, Math.round(Math.min(a, b))));
  return { start, length: Math.max(1, Math.min(limit, Math.round(Math.max(a, b))) - start) };
}

/** Host capture still owns Space, middle-button pan and two-finger pinch. */
export function FramePoint({ frame, mark, viewport, host, generation, cancelDrag, place }: {
  frame: FrameNode; mark?: PointMark; viewport: Viewport; host: RefObject<HTMLElement | null>;
  generation: RefObject<number>; cancelDrag: RefObject<(() => void) | null>;
  place: (area: MarkBox | { x: number; y: number }) => void;
}) {
  const press = useRef<{ down: PointerEvent; start: { x: number; y: number }; generation: number } | null>(null);
  const [draft, setDraft] = useState<MarkBox | null>(null);
  const left = frame.left - frame.width / 2, top = frame.top - frame.height / 2;
  const local = (e: PointerEvent) => {
    const r = host.current!.getBoundingClientRect();
    const world = screenToWorld(viewport, { x: e.clientX - r.left, y: e.clientY - r.top });
    return { x: world.x - left, y: world.y - top };
  };
  const cancel = () => {
    press.current = null;
    cancelDrag.current = null;
    setDraft(null);
  };
  useEffect(() => {
    // The host intercepts the second touch before this surface sees it.
    const pinch = (e: globalThis.PointerEvent) => {
      if (e.pointerType === "touch" && press.current?.down.pointerType === "touch") cancelDrag.current?.();
    };
    window.addEventListener("pointerdown", pinch, true);
    return () => {
      window.removeEventListener("pointerdown", pinch, true);
      cancelDrag.current = null;
    };
  }, [cancelDrag]);

  const track = (e: PointerEvent, release: boolean) => {
    const p = press.current;
    if (!p || p.down.pointerId !== e.pointerId) return;
    if (p.generation !== generation.current || !host.current) return cancel();
    const end = local(e);
    if (release) cancel();
    if (Math.hypot(e.clientX - p.down.clientX, e.clientY - p.down.clientY) < 5) {
      if (!release) return setDraft(null);
      const pixel = (value: number, size: number) => Math.min(Math.round(value), Math.ceil(size) - 1);
      if (end.x >= 0 && end.y >= 0 && end.x < frame.width && end.y < frame.height)
        place({ x: pixel(end.x, frame.width), y: pixel(end.y, frame.height) });
      return;
    }
    const x = span(p.start.x, end.x, frame.width), y = span(p.start.y, end.y, frame.height);
    const box = { x: x.start, y: y.start, w: x.length, h: y.length };
    if (release) place(box);
    else setDraft(box);
  };
  const shown = mark ?? draft;
  const box = shown && "w" in shown ? shown : null;
  return <>
    {!mark && (
      <div data-testid="canvas-point-surface" className="absolute z-10 cursor-crosshair outline-dashed outline-[rgb(var(--brand))]"
        style={{ left, top, width: frame.width, height: frame.height, outlineWidth: 2 / viewport.zoom }}
        onPointerDown={e => {
          if (e.button !== 0 || press.current || !host.current) return;
          e.stopPropagation();
          e.preventDefault();
          e.currentTarget.setPointerCapture?.(e.pointerId);
          press.current = { down: e, start: local(e), generation: generation.current };
          cancelDrag.current = cancel;
        }}
        onPointerMove={e => track(e, false)}
        onPointerUp={e => track(e, true)}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
      />
    )}
    {shown && (
      <div data-testid="canvas-point" className="pointer-events-none absolute z-10 origin-top-left text-white"
        style={{ left: left + shown.x, top: top + shown.y, transform: `scale(${1 / viewport.zoom})` }}>
        {box ? (
          <div className="absolute border-2 border-white drop-shadow-[0_0_2px_black]"
            style={{ width: box.w * viewport.zoom, height: box.h * viewport.zoom }} />
        ) : <Crosshair aria-hidden className="absolute -left-3 -top-3 size-6 drop-shadow-[0_0_2px_black]" />}
        <span className={`absolute ${box ? "bottom-1 left-0" : "left-3 top-3"} rounded-md bg-gray-950 px-2 py-1 text-xs whitespace-nowrap tabular-nums`}>
          {markLabel(shown)}
        </span>
      </div>
    )}
  </>;
}
