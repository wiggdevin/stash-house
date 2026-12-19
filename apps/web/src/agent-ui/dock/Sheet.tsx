"use client";
import { animate, useMotionValue, type MotionValue } from "motion/react";
import { useRef, type PointerEvent } from "react";
import { SHEET } from "./motion";

export const DISMISS_RATIO = 0.4;
export const DISMISS_VELOCITY = 0.11;
export const RUBBER = 0.35;
export const REST_MS = 80;

export const shouldDismiss = (dy: number, height: number, velocity: number, restedMs: number): boolean =>
  dy > height * DISMISS_RATIO || (restedMs > REST_MS ? 0 : velocity) > DISMISS_VELOCITY;

export function useSheetDrag(onDismiss: () => void, reduced: boolean): {
  y: MotionValue<number>;
  handlers: { onPointerDown: (e: PointerEvent<HTMLElement>) => void; onPointerMove: (e: PointerEvent<HTMLElement>) => void; onPointerUp: (e: PointerEvent<HTMLElement>) => void; onPointerCancel: (e: PointerEvent<HTMLElement>) => void };
} {
  const y = useMotionValue(0);
  const drag = useRef<{ id: number; startY: number; height: number; lastY: number; lastT: number; v: number } | null>(null);
  const end = (e: PointerEvent<HTMLElement>, cancelled: boolean) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (!cancelled && shouldDismiss(e.clientY - d.startY, d.height, d.v, performance.now() - d.lastT)) onDismiss();
    else if (reduced) y.set(0);
    else animate(y, 0, SHEET);
  };
  return {
    y,
    handlers: {
      onPointerDown: (e) => {
        if ((e.target as Element).closest("button, a, select, input, textarea")) return;
        const sheet = e.currentTarget.closest<HTMLElement>("[data-sheet]");
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { id: e.pointerId, startY: e.clientY, height: sheet?.offsetHeight || 1, lastY: e.clientY, lastT: performance.now(), v: 0 };
      },
      onPointerMove: (e) => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId) return;
        const now = performance.now();
        d.v = (e.clientY - d.lastY) / Math.max(1, now - d.lastT);
        d.lastY = e.clientY; d.lastT = now;
        if (!reduced) { const dy = e.clientY - d.startY; y.set(dy < 0 ? dy * RUBBER : dy); }
      },
      onPointerUp: (e) => end(e, false),
      onPointerCancel: (e) => end(e, true),
    },
  };
}
