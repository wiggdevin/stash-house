import { animate, spring } from "motion";
import { EO, FLY, REDUCED } from "./motion";

export const FILE_IN_MAX = 4;
export const FILE_IN_STAGGER_MS = 60;
export const FILE_IN_ARRIVE_AT = 0.99;
export const FILE_IN_GHOST_FADE_MS = 120;

function flyTime(at: number): number {
  const g = spring({ keyframes: [0, 1], stiffness: FLY.stiffness, damping: FLY.damping });
  let t = 0;
  for (let s = g.next(0); !s.done && s.value < at && t < 3000; s = g.next((t += 5)));
  return t;
}
export const FLY_MS = flyTime(Infinity);
export const FILE_IN_ARRIVE_MS = flyTime(FILE_IN_ARRIVE_AT);
export const FILE_IN_MS = FILE_IN_ARRIVE_MS + FILE_IN_GHOST_FADE_MS;

export type FileInResult = "flew" | "faded" | "none";
export interface FileInOptions { from: DOMRect | null; node: HTMLElement | null; thumb?: string | null; label?: string; content?: Node | null; reduced?: boolean; }

let active = 0, nextStart = 0;
const ghosts = new Set<HTMLElement>();

export const prefersReducedMotion = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
export const onScreen = (r: DOMRect | null): r is DOMRect =>
  !!r && r.width > 0 && r.height > 0 && typeof window !== "undefined" && r.right > 0 && r.bottom > 0 && r.left < window.innerWidth && r.top < window.innerHeight;

function fadeNode(node: HTMLElement, reduced: boolean, linear = false): Promise<void> {
  node.style.opacity = "0";
  const a = animate(node, { opacity: [0, 1] }, reduced ? REDUCED : { duration: FILE_IN_GHOST_FADE_MS / 1000, ease: linear ? "linear" : EO });
  return Promise.resolve(a.finished).finally(() => { node.style.opacity = ""; });
}

function makeGhost(from: DOMRect, { thumb, label, content }: FileInOptions): HTMLElement {
  const g = document.createElement("div");
  g.dataset.testid = "file-in-ghost";
  g.setAttribute("aria-hidden", "true");
  Object.assign(g.style, {
    position: "fixed", left: `${from.left}px`, top: `${from.top}px`, width: `${from.width}px`, height: `${from.height}px`,
    transformOrigin: "0 0", zIndex: "60", pointerEvents: "none", overflow: "hidden", borderRadius: "12px",
    background: "rgb(var(--gray-900))", boxShadow: "0 12px 32px rgb(0 0 0 / .45)", willChange: "transform, opacity",
  });
  if (content) g.appendChild(content);
  else if (thumb) {
    const img = document.createElement("img");
    img.src = thumb; img.alt = "";
    Object.assign(img.style, { width: "100%", height: "100%", objectFit: "cover", display: "block" });
    g.appendChild(img);
  } else if (label) {
    g.textContent = label;
    Object.assign(g.style, { padding: "12px", font: "500 12px/1.3 var(--font-sans, system-ui)", color: "rgb(var(--gray-200))" });
  }
  document.body.appendChild(g);
  ghosts.add(g);
  return g;
}

export async function fileIn(o: FileInOptions): Promise<FileInResult> {
  const { node, from } = o;
  if (!node || typeof document === "undefined") return "none";
  const reduced = o.reduced ?? prefersReducedMotion();
  if (reduced || !onScreen(from) || active >= FILE_IN_MAX) { await fadeNode(node, reduced); return "faded"; }
  active++;
  node.style.opacity = "0";
  const now = performance.now(), wait = Math.max(0, nextStart - now);
  nextStart = now + wait + FILE_IN_STAGGER_MS;
  let ghost: HTMLElement | null = null;
  try {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    if (!node.isConnected) return "none";
    const to = node.getBoundingClientRect(), dx = to.left - from.left, dy = to.top - from.top, sx = to.width / from.width, sy = to.height / from.height;
    const g = (ghost = makeGhost(from, o));
    const flight = animate(0, 1, { ...FLY, onUpdate: (p) => { g.style.transform = `translate(${dx * p}px, ${dy * p}px) scale(${1 + (sx - 1) * p}, ${1 + (sy - 1) * p})`; } });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([new Promise<void>((r) => (timer = setTimeout(r, FILE_IN_ARRIVE_MS))), flight.finished]);
      const ghostOut = animate(g, { opacity: [1, 0] }, { duration: FILE_IN_GHOST_FADE_MS / 1000, ease: "linear" });
      await Promise.all([fadeNode(node, false, true), ghostOut.finished]);
    } finally { clearTimeout(timer); flight.stop(); }
    return "flew";
  } finally {
    active--;
    if (ghost) { ghost.remove(); ghosts.delete(ghost); }
    if (node.style.opacity === "0") node.style.opacity = "";
  }
}

export function clearFileIn(): void { for (const g of ghosts) g.remove(); ghosts.clear(); }
export const fileInCount = () => ghosts.size;
