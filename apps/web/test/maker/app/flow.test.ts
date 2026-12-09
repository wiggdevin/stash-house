import { describe, expect, it } from "vitest";
import type { FrameNode, NativeNode } from "@stash/schema";
import { arrowPoints, flowLinks, hotspotAt, hotspotsOf, overlaps, rectOf, screensOf, splitStateName, statePlacement, STATE_GAP } from "@/maker/app/flow";

const M = `m_${"a".repeat(32)}`;
const M2 = `m_${"b".repeat(32)}`;
const frame = (id: string, left: number, top: number, page: number, makeId: string | null = M, extra: Partial<FrameNode> = {}): FrameNode =>
  ({ id, type: "frame", name: `Screen ${id}`, orderIndex: "a0", left, top, width: 393, height: 852, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, parentId: null, makeType: "app-screen", presetId: "app-iphone", background: "#ffffff", makeId, page, device: "iphone", ...extra }) as FrameNode;
/** A node at a frame-local top-left box. */
const node = (id: string, f: FrameNode, x: number, y: number, w: number, h: number, linkTo?: string, extra: Partial<NativeNode> = {}): NativeNode =>
  ({ id, type: "shape", shape: "rect", name: id, orderIndex: "a0", parentId: f.id, left: f.left - f.width / 2 + x + w / 2, top: f.top - f.height / 2 + y + h / 2, width: w, height: h, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, ...(linkTo ? { linkTo } : {}), ...extra }) as unknown as NativeNode;

const s1 = frame("f1", 0, 0, 0);
const s2 = frame("f2", 393 + 200, 0, 1);
const s3 = frame("f3", 2 * (393 + 200), 0, 2);

describe("flowLinks", () => {
  it("draws one forward link from the node's right edge to the target's left edge", () => {
    const btn = node("n1", s1, 40, 700, 313, 56, "f2");
    const { links, broken } = flowLinks([s1, s2, s3], new Map([["f1", [btn]]]));
    expect(broken).toEqual([]);
    expect(links).toHaveLength(1);
    const l = links[0]!;
    expect(l).toMatchObject({ nodeId: "n1", fromFrameId: "f1", toFrameId: "f2", index: 1 });
    expect(l.from).toEqual({ x: rectOf(btn).r, y: rectOf(btn).t + 28 });
    expect(l.to.x).toBe(rectOf(s2).l);
    // Every point stays between the screens or on their edges: the arrow never crosses a screen.
    for (const p of l.points.slice(1, -1)) expect(p.x > rectOf(s1).r && p.x < rectOf(s2).l).toBe(true);
  });

  it("routes a backward link around the frames, not through them", () => {
    const back = node("n2", s2, 20, 40, 60, 44, "f1");
    const { links } = flowLinks([s1, s2], new Map([["f2", [back]]]));
    const pts = links[0]!.points;
    expect(pts.at(-1)!.x).toBe(rectOf(s1).l);
    // The bypass row is above both screens.
    expect(Math.min(...pts.map((p) => p.y))).toBeLessThan(rectOf(s1).t);
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      const seg = { l: Math.min(a.x, b.x), r: Math.max(a.x, b.x) + 0.01, t: Math.min(a.y, b.y), b: Math.max(a.y, b.y) + 0.01 };
      const inner = (r: ReturnType<typeof rectOf>) => ({ l: r.l + 1, r: r.r - 1, t: r.t + 1, b: r.b - 1 });
      if (i > 1) expect(overlaps(seg, inner(rectOf(s2)))).toBe(false);
      if (i < pts.length - 1) expect(overlaps(seg, inner(rectOf(s1)))).toBe(false);
    }
  });

  it("routes to a state below through the gap between them", () => {
    const below = frame("f4", 0, 852 + STATE_GAP, 1);
    const pts = arrowPoints(rectOf(node("n", s1, 40, 700, 100, 40)), rectOf(s1), rectOf(below));
    const row = pts[2]!.y;
    expect(row).toBeGreaterThan(rectOf(s1).b);
    expect(row).toBeLessThan(rectOf(below).t);
  });

  it("lists dangling, foreign and self links as broken and skips hidden nodes", () => {
    const other = frame("g1", 4000, 0, 0, M2);
    const kids = new Map([
      ["f1", [node("a", s1, 0, 0, 10, 10, "gone"), node("b", s1, 0, 20, 10, 10, "g1"), node("c", s1, 0, 40, 10, 10, "f1"), node("d", s1, 0, 60, 10, 10, "f2", { visible: false })]],
    ]);
    const { links, broken } = flowLinks([s1, s2, other], kids);
    expect(links).toEqual([]);
    expect(broken.map((b) => b.nodeId)).toEqual(["a", "b", "c"]);
  });

  it("numbers links in screen order", () => {
    const kids = new Map([
      ["f2", [node("x", s2, 0, 0, 10, 10, "f3")]],
      ["f1", [node("y", s1, 0, 0, 10, 10, "f2")]],
    ]);
    expect(flowLinks([s3, s2, s1], kids).links.map((l) => [l.nodeId, l.index])).toEqual([["y", 1], ["x", 2]]);
  });
});

describe("hotspotAt", () => {
  const byId = new Map([s1, s2].map((f) => [f.id, f]));
  const btn = node("btn", s1, 40, 700, 313, 56, "f2");
  const label = node("label", s1, 60, 710, 200, 30);
  it("looks through an unlinked label drawn over the button", () => {
    expect(hotspotAt(byId, s1, [btn, label], { x: 100, y: 720 })?.node.id).toBe("btn");
  });
  it("misses outside any hotspot, on a hidden one, and on a dangling link", () => {
    expect(hotspotAt(byId, s1, [btn], { x: 10, y: 10 })).toBeNull();
    expect(hotspotAt(byId, s1, [{ ...btn, visible: false }], { x: 100, y: 720 })).toBeNull();
    expect(hotspotAt(byId, s1, [{ ...btn, linkTo: "gone" }], { x: 100, y: 720 })).toBeNull();
  });
  it("reports frame-local hotspot boxes", () => {
    expect(hotspotsOf(byId, s1, [btn, label])).toEqual([{ nodeId: "btn", box: { left: 40, top: 700, width: 313, height: 56 } }]);
  });
});

describe("statePlacement", () => {
  it("puts the first state straight below the screen, page after it", () => {
    const p = statePlacement([s1, s2, s3], s1, "empty");
    expect(p.left).toBe(s1.left);
    expect(p.top - 852 / 2).toBe(rectOf(s1).b + STATE_GAP);
    expect(p.name).toBe("Screen f1 · empty");
    expect(p.order).toEqual(["f1", "new", "f2", "f3"]);
    const box = rectOf({ left: p.left, top: p.top, width: 393, height: 852 });
    expect(overlaps(box, rectOf(s2))).toBe(false);
    expect(overlaps(box, rectOf(s1))).toBe(false);
  });
  it("stacks a second state below the first and keeps the base name", () => {
    const first = frame("e1", 0, 852 + STATE_GAP, 1, M, { name: "Screen f1 · empty" });
    const p = statePlacement([s1, { ...s2, page: 2 }, first], first, "error");
    expect(p.top).toBe(first.top + 852 + STATE_GAP);
    expect(p.name).toBe("Screen f1 · error");
    expect(p.order).toEqual(["f1", "e1", "new", "f2"]);
  });
  it("splits state names", () => {
    expect(splitStateName("Home · loading")).toEqual({ base: "Home", state: "loading" });
    expect(splitStateName("Home")).toEqual({ base: "Home", state: null });
  });
});

describe("screensOf", () => {
  it("returns the make's screens in page order", () => {
    expect(screensOf([s3, frame("g", 0, 0, 0, M2), s1, s2], M).map((f) => f.id)).toEqual(["f1", "f2", "f3"]);
    expect(screensOf([s1], null)).toEqual([]);
  });
});
