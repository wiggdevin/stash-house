import type { FrameNode, NativeNode } from "@stash/schema";

export type Pt = { x: number; y: number };
export type Rect = { l: number; t: number; r: number; b: number };
export type FlowLink = { nodeId: string; fromFrameId: string; toFrameId: string; index: number; from: Pt; to: Pt; points: Pt[]; label: Pt };
export type BrokenLink = { nodeId: string; frameId: string };

const ARROW_LANE = 32, ARROW_CLEAR = 48, ENTRY_INSET = 28;
export const STATE_GAP = 96;
export const APP_STATES = ["empty", "loading", "populated", "error"] as const;
export type AppState = (typeof APP_STATES)[number];
export const STATE_LABEL: Record<AppState, string> = { empty: "Empty", loading: "Loading", populated: "Populated", error: "Error" };

const byPage = (a: FrameNode, b: FrameNode) => a.page - b.page || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const rectOf = (n: Pick<FrameNode, "left" | "top" | "width" | "height"> & { scaleX?: number; scaleY?: number }): Rect => {
  const w = n.width * Math.abs(n.scaleX || 1), h = n.height * Math.abs(n.scaleY || 1);
  return { l: n.left - w / 2, t: n.top - h / 2, r: n.left + w / 2, b: n.top + h / 2 };
};
export const overlaps = (a: Rect, b: Rect) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
export const screensOf = (frames: readonly FrameNode[], makeId: string | null | undefined): FrameNode[] =>
  makeId ? frames.filter((f) => f.makeType === "app-screen" && f.makeId === makeId).sort(byPage) : [];

export function liveTarget(frames: ReadonlyMap<string, FrameNode>, from: FrameNode, n: NativeNode): FrameNode | null {
  const to = n.linkTo ? frames.get(n.linkTo) : undefined;
  return to && to.makeType === "app-screen" && from.makeId && to.makeId === from.makeId && to.id !== from.id ? to : null;
}

export function arrowPoints(node: Rect, src: Rect, dst: Rect): Pt[] {
  const s = { x: node.r, y: (node.t + node.b) / 2 };
  const ty = Math.min(Math.max(s.y, dst.t + ENTRY_INSET), dst.b - ENTRY_INSET);
  const t = { x: dst.l, y: Number.isFinite(ty) ? ty : (dst.t + dst.b) / 2 };
  const lane = dst.l - ARROW_LANE;
  if (lane >= src.r + 8) return Math.abs(s.y - t.y) < 0.5 ? [s, t] : [s, { x: lane, y: s.y }, { x: lane, y: t.y }, t];
  const out = Math.max(src.r, s.x) + ARROW_LANE;
  const row = dst.t >= src.b ? (src.b + dst.t) / 2 : dst.b <= src.t ? (dst.b + src.t) / 2 : Math.min(src.t, dst.t) - ARROW_CLEAR;
  return [s, { x: out, y: s.y }, { x: out, y: row }, { x: lane, y: row }, { x: lane, y: t.y }, t];
}

const r2 = (n: number) => Math.round(n * 100) / 100;
export const pathOf = (pts: readonly Pt[]) => pts.map((p, i) => `${i ? "L" : "M"}${r2(p.x)} ${r2(p.y)}`).join(" ");

function labelAt(pts: readonly Pt[]): Pt {
  for (let i = pts.length - 2; i > 0; i--) {
    const a = pts[i - 1]!, b = pts[i]!;
    if (Math.hypot(b.x - a.x, b.y - a.y) >= 40) return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }
  const a = pts[0]!, b = pts[1] ?? a;
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function flowLinks(frames: readonly FrameNode[], childrenOf: ReadonlyMap<string, readonly NativeNode[]>): { links: FlowLink[]; broken: BrokenLink[] } {
  const byId = new Map(frames.map((f) => [f.id, f]));
  const links: FlowLink[] = [], broken: BrokenLink[] = [];
  const screens = frames.filter((f) => f.makeType === "app-screen").sort((a, b) => (a.makeId ?? "").localeCompare(b.makeId ?? "") || byPage(a, b));
  for (const f of screens) {
    for (const n of childrenOf.get(f.id) ?? []) {
      if (!n.linkTo || n.visible === false) continue;
      const to = liveTarget(byId, f, n);
      if (!to) { broken.push({ nodeId: n.id, frameId: f.id }); continue; }
      const points = arrowPoints(rectOf(n), rectOf(f), rectOf(to));
      links.push({ nodeId: n.id, fromFrameId: f.id, toFrameId: to.id, index: links.length + 1, from: points[0]!, to: points.at(-1)!, points, label: labelAt(points) });
    }
  }
  return { links, broken };
}

export function hotspotsOf(frames: ReadonlyMap<string, FrameNode>, frame: FrameNode, children: readonly NativeNode[]) {
  const l0 = frame.left - frame.width / 2, t0 = frame.top - frame.height / 2;
  return children.filter((n) => n.visible !== false && liveTarget(frames, frame, n)).map((n) => {
    const r = rectOf(n);
    return { nodeId: n.id, box: { left: r.l - l0, top: r.t - t0, width: r.r - r.l, height: r.b - r.t } };
  });
}

export function splitStateName(name: string): { base: string; state: AppState | null } {
  const m = /^(.*) · (empty|loading|populated|error)$/.exec(name);
  return m ? { base: m[1]!, state: m[2] as AppState } : { base: name, state: null };
}

export function statePlacement(makeFrames: readonly FrameNode[], parent: FrameNode, state: AppState) {
  const p = rectOf(parent);
  const column = makeFrames.filter((f) => f.id !== parent.id && Math.abs(f.left - parent.left) < 0.5 && rectOf(f).t >= p.b);
  const bottom = Math.max(p.b, ...column.map((f) => rectOf(f).b));
  const ordered = [...makeFrames].sort(byPage);
  const family = new Set([parent.id, ...column.map((f) => f.id)]);
  const at = ordered.reduce((acc, f, i) => (family.has(f.id) ? i : acc), -1);
  const order: (string | "new")[] = ordered.map((f) => f.id);
  order.splice(at + 1, 0, "new");
  return { left: parent.left, top: bottom + STATE_GAP + parent.height / 2, name: `${splitStateName(parent.name).base} · ${state}`.slice(0, 200), order };
}
