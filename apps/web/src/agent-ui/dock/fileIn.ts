/**
 * File-in (dock.md "file-in", slice 2A): when a result card's item lands on the canvas, a ghost of the card's thumb
 * flies from the card to the new node on the FLY spring (translate + scale, fixed position, above everything). When
 * the ghost has covered 99% of the way it crossfades into the node over 120ms (ghost out, node in, together), then is
 * removed; the spring's last ~1% tail is not waited for, so the two are never both opaque (review design/2y WARN 6:
 * the node used to show at 28% of the flight, under a still-opaque ghost for ~330ms). At most four fly at
 * once, started 60ms apart; a card that is off screen, a fifth flight, or reduced motion gets no ghost: the node only
 * fades in (120ms linear). The same flight carries a generated panel from the chat to its pinned node.
 */
import { animate, spring } from "motion";
import { EO, FLY, REDUCED } from "./motion";

export const FILE_IN_MAX = 4;
export const FILE_IN_STAGGER_MS = 60;
/** Share of the way at which the ghost has arrived and the crossfade starts. */
export const FILE_IN_ARRIVE_AT = 0.99;
/** Crossfade length: the ghost fades out and the node fades in over the same 120ms. */
export const FILE_IN_GHOST_FADE_MS = 120;

/** Time (ms) at which the FLY spring from 0 to 1 first reaches `at`; with `at` = Infinity, when it settles. */
function flyTime(at: number): number {
  const g = spring({ keyframes: [0, 1], stiffness: FLY.stiffness, damping: FLY.damping });
  let t = 0;
  for (let s = g.next(0); !s.done && s.value < at && t < 3000; s = g.next((t += 5)));
  return t;
}
/** How long the FLY spring takes to settle (ms). */
export const FLY_MS = flyTime(Infinity);
/** When the ghost arrives (FILE_IN_ARRIVE_AT of the way) and the crossfade starts. */
export const FILE_IN_ARRIVE_MS = flyTime(FILE_IN_ARRIVE_AT);
/** The ghost's whole life: the flight to arrival plus the crossfade. */
export const FILE_IN_MS = FILE_IN_ARRIVE_MS + FILE_IN_GHOST_FADE_MS;

export type FileInResult = "flew" | "faded" | "none";

export interface FileInOptions {
  /** Where the ghost starts (the card thumb or the chat panel), in client px. */
  from: DOMRect | null;
  /** The node that is filing in; read at start for the end rect and faded in at 80%. */
  node: HTMLElement | null;
  /** Thumb picture; without it the ghost is a plain card with `label`. */
  thumb?: string | null;
  label?: string;
  /** A copy of what flies (the chat panel itself); wins over `thumb` and `label`. */
  content?: Node | null;
  reduced?: boolean;
}

let active = 0;
let nextStart = 0;
const ghosts = new Set<HTMLElement>();

export const prefersReducedMotion = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** True when any part of the rect is inside the window and it has a size. */
export function onScreen(r: DOMRect | null): r is DOMRect {
  if (!r || r.width <= 0 || r.height <= 0 || typeof window === "undefined") return false;
  return r.right > 0 && r.bottom > 0 && r.left < window.innerWidth && r.top < window.innerHeight;
}

/** Fade a node in, then clear the inline opacity so its own styles own it again. `linear` is the crossfade's curve. */
function fadeNode(node: HTMLElement, reduced: boolean, linear = false): Promise<void> {
  node.style.opacity = "0";
  const a = animate(node, { opacity: [0, 1] }, reduced ? REDUCED : { duration: FILE_IN_GHOST_FADE_MS / 1000, ease: linear ? "linear" : EO });
  return Promise.resolve(a.finished).finally(() => {
    node.style.opacity = "";
  });
}

function makeGhost(from: DOMRect, o: FileInOptions): HTMLElement {
  const { thumb, label, content } = o;
  const g = document.createElement("div");
  g.dataset.testid = "file-in-ghost";
  g.setAttribute("aria-hidden", "true");
  Object.assign(g.style, {
    position: "fixed",
    left: `${from.left}px`,
    top: `${from.top}px`,
    width: `${from.width}px`,
    height: `${from.height}px`,
    transformOrigin: "0 0",
    zIndex: "60",
    pointerEvents: "none",
    overflow: "hidden",
    borderRadius: "12px",
    background: "rgb(var(--gray-900))",
    boxShadow: "0 12px 32px rgb(0 0 0 / .45)",
    willChange: "transform, opacity",
  });
  if (content) {
    g.appendChild(content);
  } else if (thumb) {
    const img = document.createElement("img");
    img.src = thumb;
    img.alt = "";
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

/** Fly a ghost from `from` to `node`. Resolves when the ghost is gone (or the node faded in without one). */
export async function fileIn(o: FileInOptions): Promise<FileInResult> {
  const node = o.node;
  if (!node || typeof document === "undefined") return "none";
  const reduced = o.reduced ?? prefersReducedMotion();
  if (reduced || !onScreen(o.from) || active >= FILE_IN_MAX) {
    await fadeNode(node, reduced);
    return "faded";
  }
  const from = o.from;
  active++;
  node.style.opacity = "0";
  const now = performance.now();
  const wait = Math.max(0, nextStart - now);
  nextStart = now + wait + FILE_IN_STAGGER_MS;
  let ghost: HTMLElement | null = null;
  try {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    if (!node.isConnected) return "none";
    const to = node.getBoundingClientRect();
    const dx = to.left - from.left;
    const dy = to.top - from.top;
    const sx = to.width / from.width;
    const sy = to.height / from.height;
    const g = makeGhost(from, o);
    ghost = g;
    const flight = animate(0, 1, {
      ...FLY,
      onUpdate(p) {
        g.style.transform = `translate(${dx * p}px, ${dy * p}px) scale(${1 + (sx - 1) * p}, ${1 + (sy - 1) * p})`;
      },
    });
    // Arrived: crossfade (ghost out, node in, same 120ms linear), then drop the ghost and the spring's tail.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arrived = new Promise<void>((r) => (timer = setTimeout(r, FILE_IN_ARRIVE_MS)));
    try {
      await Promise.race([arrived, flight.finished]);
      const ghostOut = animate(g, { opacity: [1, 0] }, { duration: FILE_IN_GHOST_FADE_MS / 1000, ease: "linear" });
      await Promise.all([fadeNode(node, false, true), ghostOut.finished]);
    } finally {
      clearTimeout(timer);
      flight.stop();
    }
    return "flew";
  } finally {
    active--;
    if (ghost) {
      ghost.remove();
      ghosts.delete(ghost);
    }
    if (node.style.opacity === "0") node.style.opacity = "";
  }
}

/** Remove every ghost now (the canvas unmounts mid-flight). */
export function clearFileIn(): void {
  for (const g of ghosts) g.remove();
  ghosts.clear();
}

/** Ghosts on screen now (tests and the per-frame proof). */
export const fileInCount = () => ghosts.size;
