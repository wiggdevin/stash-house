/**
 * App screens flow geometry (A1; make-types spec section 3 "Flow"). Pure: frames and their children in, links, arrow
 * paths, hotspots and state-variant placement out. The canvas arrows (overlay.tsx), the player, the panel's FlowMap
 * and the flow sheet all use these, so they agree. Frame and node `left`/`top` are world CENTRES (see `toWorld`).
 */
import type { FrameNode, NativeNode } from "@stash/schema";

export type Pt = { x: number; y: number };
export type Rect = { l: number; t: number; r: number; b: number };
type Boxed = Pick<FrameNode, "left" | "top" | "width" | "height">;

export const rectOf = (n: Boxed & { scaleX?: number; scaleY?: number }): Rect => {
  const w = n.width * Math.abs(n.scaleX || 1);
  const h = n.height * Math.abs(n.scaleY || 1);
  return { l: n.left - w / 2, t: n.top - h / 2, r: n.left + w / 2, b: n.top + h / 2 };
};
export const overlaps = (a: Rect, b: Rect) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
const inside = (p: Pt, r: Rect) => p.x >= r.l && p.x <= r.r && p.y >= r.t && p.y <= r.b;

/** World px the vertical leg of an arrow keeps from its target's left edge, so the head never hides under a card. */
export const ARROW_LANE = 32;
/** How far a bypass route clears the frames it goes around. */
export const ARROW_CLEAR = 48;
/** The arrow enters its target at least this far inside the target's top and bottom edge. */
const ENTRY_INSET = 28;
/** Space between a screen and the state variant below it (the frame label needs some). */
export const STATE_GAP = 96;

export const APP_STATES = ["empty", "loading", "populated", "error"] as const;
export type AppState = (typeof APP_STATES)[number];
export const STATE_LABEL: Record<AppState, string> = { empty: "Empty", loading: "Loading", populated: "Populated", error: "Error" };

/** The app-screen frames of a make in page order (then id), like `makeFrames`. */
export function screensOf(frames: readonly FrameNode[], makeId: string | null | undefined): FrameNode[] {
  if (!makeId) return [];
  return frames
    .filter((f) => f.makeType === "app-screen" && f.makeId === makeId)
    .sort((a, b) => a.page - b.page || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export type FlowLink = {
  nodeId: string;
  fromFrameId: string;
  toFrameId: string;
  /** 1-based, in screen order then node order: the number the flow sheet prints. */
  index: number;
  from: Pt;
  to: Pt;
  /** Polyline points from the node's right edge to the target's left edge. */
  points: Pt[];
  /** Where the number sits (the middle of the leg before the head). */
  label: Pt;
};
export type BrokenLink = { nodeId: string; frameId: string };

/** A link is live when its target is an app-screen frame of the same make (and not its own screen). */
export function liveTarget(frames: ReadonlyMap<string, FrameNode>, from: FrameNode, n: NativeNode): FrameNode | null {
  if (!n.linkTo) return null;
  const to = frames.get(n.linkTo);
  if (!to || to.makeType !== "app-screen" || !from.makeId || to.makeId !== from.makeId || to.id === from.id) return null;
  return to;
}

/**
 * The arrow from a node's right edge to the target's left edge. Forward (target to the right with room for the lane):
 * right, down or up in the lane, right into the target. Otherwise (a screen to the left, a state below): out to the
 * right of the source screen, along a clear row between or above the frames, down the lane, into the target.
 */
export function arrowPoints(node: Rect, src: Rect, dst: Rect): Pt[] {
  const s = { x: node.r, y: (node.t + node.b) / 2 };
  const ty = Math.min(Math.max(s.y, dst.t + ENTRY_INSET), dst.b - ENTRY_INSET);
  const t = { x: dst.l, y: Number.isFinite(ty) ? ty : (dst.t + dst.b) / 2 };
  const lane = dst.l - ARROW_LANE;
  if (lane >= src.r + 8) {
    if (Math.abs(s.y - t.y) < 0.5) return [s, t];
    return [s, { x: lane, y: s.y }, { x: lane, y: t.y }, t];
  }
  const out = Math.max(src.r, s.x) + ARROW_LANE;
  const row = dst.t >= src.b ? (src.b + dst.t) / 2 : dst.b <= src.t ? (dst.b + src.t) / 2 : Math.min(src.t, dst.t) - ARROW_CLEAR;
  return [s, { x: out, y: s.y }, { x: out, y: row }, { x: lane, y: row }, { x: lane, y: t.y }, t];
}

/** SVG path data for a polyline. */
export const pathOf = (pts: readonly Pt[]) => pts.map((p, i) => `${i ? "L" : "M"}${round(p.x)} ${round(p.y)}`).join(" ");
const round = (n: number) => Math.round(n * 100) / 100;

/** The middle of the last leg that is long enough, else the middle of the first. */
function labelAt(pts: readonly Pt[]): Pt {
  for (let i = pts.length - 1; i > 0; i--) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    if (Math.hypot(b.x - a.x, b.y - a.y) >= 40 && i !== pts.length - 1) return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }
  const a = pts[0]!;
  const b = pts[1] ?? a;
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * Every live link drawn from these frames (only app-screen frames with a make), plus the dangling ones: a target that
 * was deleted, is not an app screen of the same make, or is the node's own screen. Hidden nodes never link.
 */
export function flowLinks(frames: readonly FrameNode[], childrenOf: ReadonlyMap<string, readonly NativeNode[]>): { links: FlowLink[]; broken: BrokenLink[] } {
  const byId = new Map(frames.map((f) => [f.id, f]));
  const links: FlowLink[] = [];
  const broken: BrokenLink[] = [];
  const screens = frames.filter((f) => f.makeType === "app-screen").sort((a, b) => (a.makeId ?? "").localeCompare(b.makeId ?? "") || a.page - b.page || (a.id < b.id ? -1 : 1));
  for (const f of screens) {
    for (const n of childrenOf.get(f.id) ?? []) {
      if (!n.linkTo || n.visible === false) continue;
      const to = liveTarget(byId, f, n);
      if (!to) {
        broken.push({ nodeId: n.id, frameId: f.id });
        continue;
      }
      const points = arrowPoints(rectOf(n), rectOf(f), rectOf(to));
      links.push({ nodeId: n.id, fromFrameId: f.id, toFrameId: to.id, index: links.length + 1, from: points[0]!, to: points[points.length - 1]!, points, label: labelAt(points) });
    }
  }
  return { links, broken };
}

/**
 * The hotspot under a frame-local point: the topmost visible node there whose link is live. Nodes are flat, so a text
 * label drawn over a linked button must not swallow the click: unlinked nodes are looked through.
 */
export function hotspotAt(frames: ReadonlyMap<string, FrameNode>, frame: FrameNode, children: readonly NativeNode[], local: Pt): { node: NativeNode; to: FrameNode } | null {
  const world = { x: frame.left - frame.width / 2 + local.x, y: frame.top - frame.height / 2 + local.y };
  for (let i = children.length - 1; i >= 0; i--) {
    const n = children[i]!;
    if (n.visible === false || !inside(world, rectOf(n))) continue;
    const to = liveTarget(frames, frame, n);
    if (to) return { node: n, to };
  }
  return null;
}

/** Every live hotspot of a screen, frame-local boxes (the player's miss flash). */
export function hotspotsOf(frames: ReadonlyMap<string, FrameNode>, frame: FrameNode, children: readonly NativeNode[]): { nodeId: string; box: { left: number; top: number; width: number; height: number } }[] {
  const l0 = frame.left - frame.width / 2;
  const t0 = frame.top - frame.height / 2;
  return children
    .filter((n) => n.visible !== false && liveTarget(frames, frame, n))
    .map((n) => {
      const r = rectOf(n);
      return { nodeId: n.id, box: { left: r.l - l0, top: r.t - t0, width: r.r - r.l, height: r.b - r.t } };
    });
}

/** "Welcome · empty" → base "Welcome", state "empty". A screen with no state suffix is its own base. */
export function splitStateName(name: string): { base: string; state: AppState | null } {
  const m = /^(.*) · (empty|loading|populated|error)$/.exec(name);
  return m ? { base: m[1]!, state: m[2] as AppState } : { base: name, state: null };
}

/**
 * Where a new state variant of `parent` goes: same centre x (so the same `left`, the screens being the same size),
 * below the lowest frame of the same make that stands in the parent's column. The page goes after the parent and its
 * earlier variants. Returns the new centre, the page order of every frame of the make with "new" in place, and the name.
 */
export function statePlacement(makeFrames: readonly FrameNode[], parent: FrameNode, state: AppState): { left: number; top: number; name: string; order: (string | "new")[] } {
  const p = rectOf(parent);
  const column = makeFrames.filter((f) => f.id !== parent.id && Math.abs(f.left - parent.left) < 0.5 && rectOf(f).t >= p.b);
  const bottom = Math.max(p.b, ...column.map((f) => rectOf(f).b));
  const ordered = [...makeFrames].sort((a, b) => a.page - b.page || (a.id < b.id ? -1 : 1));
  const family = new Set([parent.id, ...column.map((f) => f.id)]);
  let at = -1;
  ordered.forEach((f, i) => {
    if (family.has(f.id)) at = i;
  });
  const order: (string | "new")[] = ordered.map((f) => f.id);
  order.splice(at + 1, 0, "new");
  const { base } = splitStateName(parent.name);
  return { left: parent.left, top: bottom + STATE_GAP + parent.height / 2, name: `${base} · ${state}`.slice(0, 200), order };
}
