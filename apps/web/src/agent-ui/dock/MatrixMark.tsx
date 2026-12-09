"use client";
/**
 * The dock's 7×7 matrix mark (owner: Agent-B; dock.md §2, §7). One persistent SVG in every state (§12 item 6): lit
 * dots are off-white, unlit dots stay at .09. While busy the dots step through the verb's pattern at about 11 fps;
 * done draws the check; under reduced motion it shows the drawer glyph, static.
 */
import { useEffect, useState } from "react";

export type MarkPattern = "idle" | "think" | "read" | "place" | "done";

const N = 7;
const at = (i: number) => 1.5 + i * 2.83;
const DRAWER = (x: number, y: number) => (y >= 1 && y <= 5 && (y === 1 || y === 5 || x === 0 || x === 6)) || (y === 3 && x >= 2 && x <= 4);
const CHECK = new Set(["0,3", "1,4", "2,5", "3,4", "4,3", "5,2", "6,1"]);

/** Dot opacity for a pattern at frame f (exported for tests). */
export function dot(pattern: MarkPattern, x: number, y: number, f: number, reduced = false): number {
  if (pattern === "done") return CHECK.has(`${x},${y}`) ? 1 : 0;
  if (pattern === "idle" || reduced) return DRAWER(x, y) ? (pattern === "idle" ? 1 : 0.7) : 0;
  if (pattern === "think") {
    const d = (x + y + 14 - (f % 9)) % 9;
    return d === 0 ? 1 : d === 1 ? 0.55 : d === 2 ? 0.22 : 0;
  }
  if (pattern === "read") {
    const r = (f % 9) - 1;
    return y === r ? 1 : y === r - 1 ? 0.35 : 0;
  }
  if (y === 6) return 0.55;
  const drop = (f + x * 3) % 10;
  return y === drop ? 1 : y === drop - 1 ? 0.3 : 0;
}

export function MatrixMark({ pattern, reduced, size = 20, className }: { pattern: MarkPattern; reduced: boolean; size?: number; className?: string }) {
  const [f, setF] = useState(0);
  const moving = !reduced && (pattern === "think" || pattern === "read" || pattern === "place");
  useEffect(() => {
    if (!moving) return;
    const t = setInterval(() => setF((v) => v + 1), 90);
    return () => clearInterval(t);
  }, [moving]);
  const dots = [];
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const o = dot(pattern, x, y, f, reduced);
      dots.push(<circle key={`${x},${y}`} cx={at(x)} cy={at(y)} r={1.05} fill="#fdfdfd" opacity={o > 0 ? o : 0.09} />);
    }
  return (
    <svg data-testid="agent-mark" data-pattern={pattern} viewBox="0 0 20 20" width={size} height={size} aria-hidden className={className}>
      {dots}
    </svg>
  );
}
