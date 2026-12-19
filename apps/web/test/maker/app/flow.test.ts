import { describe, expect, it } from "vitest";
import { EXPORT_LIMITS, type FrameNode, type NativeNode } from "@stash/schema";
import { arrowPoints, flowLinks, hotspotsOf, overlaps, rectOf, screensOf, splitStateName, statePlacement, STATE_GAP } from "@/maker/app/flow";
import { flowSheetHtml, flowSheetLayout, FLOW_SHEET } from "@/maker/app/sheet";

const M = `m_${"a".repeat(32)}`, M2 = `m_${"b".repeat(32)}`;
const frame = (id: string, left: number, top: number, page: number, makeId: string | null = M, extra: Partial<FrameNode> = {}): FrameNode =>
  ({ id, type: "frame", name: `Screen ${id}`, orderIndex: "a0", left, top, width: 393, height: 852, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, parentId: null, makeType: "app-screen", presetId: "app-iphone", background: "#ffffff", makeId, page, device: "iphone", ...extra }) as FrameNode;
const node = (id: string, f: FrameNode, x: number, y: number, w: number, h: number, linkTo?: string, extra: Partial<NativeNode> = {}): NativeNode =>
  ({ id, type: "shape", shape: "rect", name: id, orderIndex: "a0", parentId: f.id, left: f.left - f.width / 2 + x + w / 2, top: f.top - f.height / 2 + y + h / 2, width: w, height: h, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, ...(linkTo ? { linkTo } : {}), ...extra }) as unknown as NativeNode;
const textNode = (id: string, f: FrameNode, text: string): NativeNode =>
  ({ id, type: "text", text, name: text, orderIndex: "a2", parentId: f.id, left: f.left - f.width / 2 + 196, top: f.top - f.height / 2 + 752, width: 200, height: 24, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, fontFamily: "Inter", fontSize: 17, fontWeight: 600, color: "#ffffff", align: "center", lineHeight: 1.2 }) as unknown as NativeNode;

const s1 = frame("f1", 0, 0, 0, M, { name: "Welcome" });
const s2 = frame("f2", 593, 0, 1, M, { name: "Sign up" });
const s3 = frame("f3", 1186, 0, 2, M, { name: "Done" });

describe("flow geometry", () => {
  it("routes forward, backward, and downward arrows; flags broken links; numbers in screen order", () => {
    const btn = node("n1", s1, 40, 700, 313, 56, "f2");
    const { links, broken } = flowLinks([s1, s2, s3], new Map([["f1", [btn]]]));
    expect(broken).toEqual([]);
    expect(links[0]).toMatchObject({ nodeId: "n1", fromFrameId: "f1", toFrameId: "f2", index: 1, from: { x: rectOf(btn).r, y: rectOf(btn).t + 28 } });
    expect(links[0]!.to.x).toBe(rectOf(s2).l);
    for (const p of links[0]!.points.slice(1, -1)) expect(p.x > rectOf(s1).r && p.x < rectOf(s2).l).toBe(true);

    const backPts = flowLinks([s1, s2], new Map([["f2", [node("n2", s2, 20, 40, 60, 44, "f1")]]])).links[0]!.points;
    expect(backPts.at(-1)!.x).toBe(rectOf(s1).l);
    expect(Math.min(...backPts.map((p) => p.y))).toBeLessThan(rectOf(s1).t);

    const below = frame("f4", 0, 852 + STATE_GAP, 1);
    const downRow = arrowPoints(rectOf(node("n", s1, 40, 700, 100, 40)), rectOf(s1), rectOf(below))[2]!.y;
    expect(downRow).toBeGreaterThan(rectOf(s1).b);
    expect(downRow).toBeLessThan(rectOf(below).t);

    const other = frame("g1", 4000, 0, 0, M2);
    const bad = flowLinks([s1, s2, other], new Map([["f1", [node("a", s1, 0, 0, 10, 10, "gone"), node("b", s1, 0, 20, 10, 10, "g1"), node("c", s1, 0, 40, 10, 10, "f1"), node("d", s1, 0, 60, 10, 10, "f2", { visible: false })]]]));
    expect(bad.links).toEqual([]);
    expect(bad.broken.map((b) => b.nodeId)).toEqual(["a", "b", "c"]);

    expect(flowLinks([s3, s2, s1], new Map([["f2", [node("x", s2, 0, 0, 10, 10, "f3")]], ["f1", [node("y", s1, 0, 0, 10, 10, "f2")]]])).links.map((l) => [l.nodeId, l.index])).toEqual([["y", 1], ["x", 2]]);
  });

  it("computes hotspots, screensOf, splitStateName, and statePlacement", () => {
    const byId = new Map([s1, s2].map((f) => [f.id, f]));
    expect(hotspotsOf(byId, s1, [node("btn", s1, 40, 700, 313, 56, "f2"), node("lbl", s1, 60, 710, 200, 30)])).toEqual([{ nodeId: "btn", box: { left: 40, top: 700, width: 313, height: 56 } }]);
    expect(screensOf([s3, frame("g", 0, 0, 0, M2), s1, s2], M).map((f) => f.id)).toEqual(["f1", "f2", "f3"]);
    expect(screensOf([s1], null)).toEqual([]);
    expect(splitStateName("Home · loading")).toEqual({ base: "Home", state: "loading" });
    expect(splitStateName("Home")).toEqual({ base: "Home", state: null });

    const p1 = statePlacement([s1, s2, s3], s1, "empty");
    expect(p1).toMatchObject({ left: s1.left, name: "Welcome · empty", order: ["f1", "new", "f2", "f3"] });
    expect(overlaps(rectOf({ left: p1.left, top: p1.top, width: 393, height: 852 }), rectOf(s1))).toBe(false);
    const first = frame("e1", 0, 852 + STATE_GAP, 1, M, { name: "Welcome · empty" });
    expect(statePlacement([s1, { ...s2, page: 2 }, first], first, "error")).toMatchObject({ top: first.top + 852 + STATE_GAP, name: "Welcome · error", order: ["f1", "e1", "new", "f2"] });
  });
});

describe("flowSheetLayout & flowSheetHtml", () => {
  const three = [
    { frame: s1, children: [node("b1", s1, 32, 724, 329, 56, "f2", { name: "Button" }), textNode("t1", s1, "Get started")] },
    { frame: s2, children: [node("b2", s2, 32, 724, 329, 56, "f3", { name: "Button" })] },
    { frame: s3, children: [] },
  ];

  it("lays out rows, stacks state variants, wraps under edge caps, and applies desktop bezel to custom frames", () => {
    const g = flowSheetLayout(three);
    expect(g.k).toBe(1);
    expect(g.width).toBeGreaterThan(3 * 393);
    expect(g.boxes.map((b) => b.frameId)).toEqual(["f1", "f2", "f3"]);
    expect(g.links.map((l) => [l.index, l.fromFrameId, l.toFrameId])).toEqual([[1, "f1", "f2"], [2, "f2", "f3"]]);
    expect(g.links[0]!.from.x).toBe(g.boxes[0]!.x + 32 + 329);
    expect(g.links[0]!.to.x).toBe(g.boxes[1]!.x);

    const v = frame("f1e", 0, 1100, 1, M, { name: "Welcome · empty" });
    const gv = flowSheetLayout([three[0]!, { frame: v, children: [] }, { ...three[1]!, frame: { ...s2, page: 2 } }]);
    expect(gv.boxes[1]!.x).toBe(gv.boxes[0]!.x);
    expect(gv.boxes[1]!.y).toBeGreaterThan(gv.boxes[0]!.y + gv.boxes[0]!.h);

    const wide = Array.from({ length: 8 }, (_, i) => ({ frame: frame(`d${i}`, i * 1600, 0, i, M, { name: `Page ${i + 1}`, width: 1440, height: 900, presetId: "app-desktop", device: "desktop" }), children: [] }));
    for (const scale of [1, 2]) {
      const gw = flowSheetLayout(wide, scale);
      expect(gw.width * scale).toBeLessThanOrEqual(EXPORT_LIMITS.maxEdgePx);
      expect(gw.height * scale).toBeLessThanOrEqual(EXPORT_LIMITS.maxEdgePx);
      expect(gw.columns).toBeLessThan(8);
    }
    const custom = frame("c1", 0, 0, 0, M, { name: "Custom", width: 600, height: 400, presetId: "custom", device: undefined });
    expect(flowSheetLayout([{ frame: custom, children: [] }]).boxes[0]).toMatchObject({ bezel: 6, radius: 10 });
  });

  it("renders static HTML with escaped title, screens, arrows, legend, and empty-link state", () => {
    const html = flowSheetHtml({ title: "Onboarding <3>", screens: three, fonts: new Map() });
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("Onboarding &lt;3&gt;");
    expect(html.match(/data-screen=/g)).toHaveLength(3);
    expect(html.match(/data-arrow=/g)).toHaveLength(2);
    expect(html).toContain("Welcome: “Get started” goes to Sign up");
    expect(html).toContain("Sign up: “Button” goes to Done");
    expect(html).toContain("3 screens · 2 links");
    expect(html).toContain(FLOW_SHEET.arrow);

    const empty = flowSheetHtml({ title: "Flow", screens: [{ frame: s1, children: [] }], fonts: new Map() });
    expect(empty).toContain("No links yet.");
    expect(empty).toContain("1 screen · 0 links");
  });
});
