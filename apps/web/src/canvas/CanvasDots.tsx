"use client";

import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { clampZoom, type Viewport } from "./viewport";

const STEP = 40;
const RADIUS = 120;
const PULL = 3;
const HALF = RADIUS + 4;

// Keep the original half-cell phase. At the zoom limits, show every other dot or subdivide
// the existing cells, so shared dots stay at the same world coordinates across a level change.
export function dotGrid({ x, y, zoom }: Viewport) {
  const base = STEP * clampZoom(zoom);
  let step = base;
  while (step < 16) step *= 2;
  while (step > 64) step /= 2;
  return { step, x: x + base / 2, y: y + base / 2 };
}

// Paint only the small moving patch. Cover the resting dots before drawing their displaced copies.
function paint(ctx: CanvasRenderingContext2D, grid: ReturnType<typeof dotGrid>, x: number, y: number, strength: number, page: string, dot: string) {
  ctx.clearRect(0, 0, HALF * 2, HALF * 2);
  const { step } = grid;
  const first = (offset: number) => offset - Math.floor((offset + RADIUS) / step) * step;
  const left = first(grid.x - x);
  const top = first(grid.y - y);
  for (let dx = left; dx < RADIUS; dx += step) {
    for (let dy = top; dy < RADIUS; dy += step) {
      const t = Math.hypot(dx, dy) / RADIUS;
      if (t >= 1) continue;
      // t(1−t)² peaks at 4/27 and reaches the boundary with zero slope.
      const scale = 1 - (27 / 4) * PULL * strength * (1 - t) ** 2 / RADIUS;
      ctx.fillStyle = page;
      ctx.fillRect(HALF + dx - 3, HALF + dy - 3, 6, 6);
      ctx.fillStyle = dot;
      // The hard CSS gradient covers four whole pixels at 1×. Match its weight at rest.
      if (window.devicePixelRatio === 1) {
        ctx.fillRect(HALF + dx * scale - 1, HALF + dy * scale - 1, 2, 2);
        continue;
      }
      ctx.beginPath();
      ctx.arc(HALF + dx * scale, HALF + dy * scale, 1, 0, 2 * Math.PI);
      ctx.fill();
    }
  }
}

export function CanvasDots({ viewport }: { viewport: Viewport }) {
  const grid = useMemo(() => dotGrid(viewport), [viewport]);
  const patch = useRef<HTMLCanvasElement>(null);
  const current = useRef(grid);
  const reset = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    current.current = grid;
    reset.current?.();
  }, [grid]);

  useEffect(() => {
    const el = patch.current!;
    const host = el.parentElement!;
    const motion = window.matchMedia?.("(pointer: fine) and (prefers-reduced-motion: no-preference)");
    if (!motion) return;
    let frame = 0, x = 0, y = 0, strength = 0, last = 0;
    let over = false;
    let ctx: CanvasRenderingContext2D | null = null;
    let page = "", dot = "";
    const stop = () => {
      if (!frame && el.hidden) return;
      if (frame) cancelAnimationFrame(frame);
      frame = strength = last = 0;
      over = false;
      el.hidden = true;
    };
    reset.current = stop;
    const draw = (now: number) => {
      frame = 0;
      const goal = over ? 1 : 0;
      strength += (goal - strength) * (1 - Math.exp(-(last ? now - last : 16) / 42));
      last = now;
      if (Math.abs(goal - strength) < 0.015) strength = goal;
      if (!strength) return stop();
      el.style.transform = `translate(${x - HALF}px, ${y - HALF}px)`;
      paint(ctx!, current.current, x, y, strength, page, dot);
      if (el.hidden) el.hidden = false;
      if (strength !== goal) frame = requestAnimationFrame(draw);
    };
    const leave = () => {
      if (!over) return;
      over = false;
      last = 0;
      if (!frame) frame = requestAnimationFrame(draw);
    };
    const move = (e: PointerEvent) => {
      if (!motion.matches || e.buttons || e.pointerType !== "mouse") return stop();
      if (e.target !== host) return leave();
      if (!over) {
        ctx = el.getContext("2d");
        if (!ctx) return;
        const ratio = window.devicePixelRatio;
        const size = Math.round(HALF * 2 * ratio);
        if (el.width !== size || el.height !== size) {
          el.width = el.height = size;
          ctx.scale(ratio, ratio);
        }
        const style = getComputedStyle(el);
        page = `rgb(${style.getPropertyValue("--page")})`;
        dot = style.color;
        last = 0;
      }
      over = true;
      x = e.offsetX;
      y = e.offsetY;
      if (!frame) frame = requestAnimationFrame(draw);
    };
    host.addEventListener("pointermove", move, true);
    host.addEventListener("pointerleave", leave);
    host.addEventListener("pointerdown", stop, true);
    window.addEventListener("blur", leave);
    motion.addEventListener("change", stop);
    return () => {
      stop();
      host.removeEventListener("pointermove", move, true);
      host.removeEventListener("pointerleave", leave);
      host.removeEventListener("pointerdown", stop, true);
      window.removeEventListener("blur", leave);
      motion.removeEventListener("change", stop);
    };
  }, []);

  return (
    <>
      <div aria-hidden className="pointer-events-none absolute inset-0" style={{
        backgroundImage: "radial-gradient(rgb(var(--gray-800)) 1px, transparent 1px)",
        backgroundSize: `${grid.step}px ${grid.step}px`,
        backgroundPosition: `${grid.x - grid.step / 2}px ${grid.y - grid.step / 2}px`,
      }} />
      <canvas ref={patch} hidden aria-hidden className="pointer-events-none absolute left-0 top-0 text-gray-800" style={{ width: HALF * 2, height: HALF * 2 }} />
    </>
  );
}
