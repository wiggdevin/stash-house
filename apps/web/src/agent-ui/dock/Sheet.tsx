"use client";
import { animate, useMotionValue } from "motion/react";
import { useRef, type PointerEvent } from "react";
import { SHEET } from "./motion";

export const shouldDismiss = (dy: number, height: number, velocity: number, restedMs: number) => dy > height * 0.4 || (restedMs > 80 ? 0 : velocity) > 0.11;

export function useSheetDrag(onDismiss: () => void, reduced: boolean) {
  const y = useMotionValue(0), drag = useRef<{ id: number; startY: number; height: number; lastY: number; lastT: number; v: number } | null>(null);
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
      onPointerDown: (e: PointerEvent<HTMLElement>) => {
        if ((e.target as Element).closest("button, a, select, input, textarea")) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { id: e.pointerId, startY: e.clientY, height: e.currentTarget.closest<HTMLElement>("[data-sheet]")?.offsetHeight || 1, lastY: e.clientY, lastT: performance.now(), v: 0 };
      },
      onPointerMove: (e: PointerEvent<HTMLElement>) => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId) return;
        const now = performance.now();
        d.v = (e.clientY - d.lastY) / Math.max(1, now - d.lastT); d.lastY = e.clientY; d.lastT = now;
        if (!reduced) { const dy = e.clientY - d.startY; y.set(dy < 0 ? dy * 0.35 : dy); }
      },
      onPointerUp: (e: PointerEvent<HTMLElement>) => end(e, false),
      onPointerCancel: (e: PointerEvent<HTMLElement>) => end(e, true),
    },
  };
}
