"use client";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { on } from "./utils";
import { clampZoom, type Viewport } from "./viewport";

const STEP = 40, RADIUS = 120, PULL = 3, HALF = RADIUS + 4;

export function dotGrid({ x, y, zoom }: Viewport) {
  const base = STEP * clampZoom(zoom);
  let step = base;
  while (step < 16) step *= 2;
  while (step > 64) step /= 2;
  return { step, x: x + base / 2, y: y + base / 2 };
}

function paint(ctx: CanvasRenderingContext2D, grid: ReturnType<typeof dotGrid>, x: number, y: number, strength: number, page: string, dot: string) {
  ctx.clearRect(0, 0, HALF * 2, HALF * 2);
  const { step } = grid, first = (o: number) => o - Math.floor((o + RADIUS) / step) * step;
  for (let dx = first(grid.x - x); dx < RADIUS; dx += step) {
    for (let dy = first(grid.y - y); dy < RADIUS; dy += step) {
      const t = Math.hypot(dx, dy) / RADIUS;
      if (t >= 1) continue;
      const scale = 1 - ((27 / 4) * PULL * strength * (1 - t) ** 2) / RADIUS;
      ctx.fillStyle = page; ctx.fillRect(HALF + dx - 3, HALF + dy - 3, 6, 6);
      ctx.fillStyle = dot;
      if (window.devicePixelRatio === 1) ctx.fillRect(HALF + dx * scale - 1, HALF + dy * scale - 1, 2, 2);
      else { ctx.beginPath(); ctx.arc(HALF + dx * scale, HALF + dy * scale, 1, 0, 2 * Math.PI); ctx.fill(); }
    }
  }
}

export function CanvasDots({ viewport }: { viewport: Viewport }) {
  const grid = useMemo(() => dotGrid(viewport), [viewport]);
  const patch = useRef<HTMLCanvasElement>(null), current = useRef(grid), reset = useRef<() => void>(undefined);
  useLayoutEffect(() => { current.current = grid; reset.current?.(); }, [grid]);

  useEffect(() => {
    const el = patch.current!, host = el.parentElement!, motion = window.matchMedia?.("(pointer: fine) and (prefers-reduced-motion: no-preference)");
    if (!motion) return;
    let frame = 0, x = 0, y = 0, strength = 0, last = 0, over = false, page = "", dot = "", ctx: CanvasRenderingContext2D | null = null;
    const stop = () => { if (!frame && el.hidden) return; if (frame) cancelAnimationFrame(frame); frame = strength = last = 0; over = false; el.hidden = true; };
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
      el.hidden = false;
      if (strength !== goal) frame = requestAnimationFrame(draw);
    };
    const leave = () => { if (over) { over = false; last = 0; frame ||= requestAnimationFrame(draw); } };
    const move = (e: PointerEvent) => {
      if (!motion.matches || e.buttons || e.pointerType !== "mouse") return stop();
      if (e.target !== host) return leave();
      if (!over) {
        if (!(ctx = el.getContext("2d"))) return;
        const ratio = window.devicePixelRatio, size = Math.round(HALF * 2 * ratio);
        if (el.width !== size || el.height !== size) (el.width = el.height = size, ctx.scale(ratio, ratio));
        const style = getComputedStyle(el); page = `rgb(${style.getPropertyValue("--page")})`; dot = style.color; last = 0;
      }
      over = true; x = e.offsetX; y = e.offsetY; frame ||= requestAnimationFrame(draw);
    };
    const off = on([host, "pointermove", move as EventListener, true], [host, "pointerleave", leave], [host, "pointerdown", stop, true], [window, "blur", leave], [motion, "change", stop]);
    return () => { stop(); off(); };
  }, []);

  return (
    <>
      <div aria-hidden className="pointer-events-none absolute inset-0 text-gray-800" style={{ backgroundImage: "radial-gradient(currentColor 1px, transparent 1px)", backgroundSize: `${grid.step}px ${grid.step}px`, backgroundPosition: `${grid.x - grid.step / 2}px ${grid.y - grid.step / 2}px` }} />
      <canvas ref={patch} hidden aria-hidden className="pointer-events-none absolute left-0 top-0 text-gray-800" style={{ width: HALF * 2, height: HALF * 2 }} />
    </>
  );
}
