"use client";
/**
 * The open dock's depth scrim over the canvas (a 60% black gradient up the bottom half). 3z WARN 7: it is cut away over
 * the interactive chrome (the Inspector and pinned panels), so their enabled controls never look disabled; only the
 * canvas itself takes the depth cue. The holes follow those elements each frame while the scrim is shown.
 */
import { motion } from "motion/react";
import { useEffect, useId, useState } from "react";

/** What the scrim leaves clear: the Inspector and every pinned panel on the canvas. */
export const SCRIM_CLEAR = "[data-testid=maker-inspector], [data-testid^=canvas-live-panel-]";

type Hole = { x: number; y: number; w: number; h: number };

function readHoles(origin: { left: number; top: number }): Hole[] {
  const out: Hole[] = [];
  document.querySelectorAll(SCRIM_CLEAR).forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) out.push({ x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height });
  });
  return out;
}

export function Scrim({ origin, transition }: { origin: { left: number; top: number }; transition: object }) {
  const id = useId().replace(/:/g, "");
  const [holes, setHoles] = useState<Hole[]>(() => (typeof document === "undefined" ? [] : readHoles(origin)));
  useEffect(() => {
    let raf = 0;
    let last = "";
    const tick = () => {
      const next = readHoles(origin);
      const key = JSON.stringify(next);
      if (key !== last) {
        last = key;
        setHoles(next);
      }
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [origin.left, origin.top]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <motion.svg
      key="scrim"
      aria-hidden
      data-testid="agent-scrim"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={transition}
      className="pointer-events-none absolute inset-0 size-full"
    >
      <defs>
        <linearGradient id={`g${id}`} x1="0" y1="1" x2="0" y2="0">
          <stop offset="0" stopColor="#000" stopOpacity="0.6" />
          <stop offset="0.5" stopColor="#000" stopOpacity="0" />
        </linearGradient>
        <mask id={`m${id}`}>
          <rect width="100%" height="100%" fill="#fff" />
          {holes.map((h, i) => (
            <rect key={i} data-hole x={h.x} y={h.y} width={h.w} height={h.h} rx={16} fill="#000" />
          ))}
        </mask>
      </defs>
      <rect width="100%" height="100%" fill={`url(#g${id})`} mask={`url(#m${id})`} />
    </motion.svg>
  );
}
