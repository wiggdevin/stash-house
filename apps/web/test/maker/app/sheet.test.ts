/** App flow sheet (A1): layout, wrapping under the edge cap, variants under their parent, numbered arrows, no scripts. */
import { describe, expect, it } from "vitest";
import { EXPORT_LIMITS, type FrameNode, type NativeNode } from "@stash/schema";
import { flowSheetHtml, flowSheetLayout, FLOW_SHEET } from "@/maker/app/sheet";

const M = `m_${"d".repeat(32)}`;
const frame = (id: string, name: string, left: number, top: number, page: number, extra: Partial<FrameNode> = {}): FrameNode =>
  ({ id, type: "frame", name, orderIndex: "a0", left, top, width: 393, height: 852, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, parentId: null, makeType: "app-screen", presetId: "app-iphone", background: "#ffffff", makeId: M, page, device: "iphone", ...extra }) as FrameNode;
const shape = (id: string, f: FrameNode, linkTo?: string): NativeNode =>
  ({ id, type: "shape", shape: "rect", name: "Button", orderIndex: "a1", parentId: f.id, left: f.left - f.width / 2 + 32 + 164.5, top: f.top - f.height / 2 + 724 + 28, width: 329, height: 56, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, fill: "#111111", stroke: null, strokeWidth: 0, radius: 28, ...(linkTo ? { linkTo } : {}) }) as unknown as NativeNode;
const label = (id: string, f: FrameNode, text: string): NativeNode =>
  ({ id, type: "text", text, name: text, orderIndex: "a2", parentId: f.id, left: f.left - f.width / 2 + 196, top: f.top - f.height / 2 + 752, width: 200, height: 24, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, fontFamily: "Inter", fontSize: 17, fontWeight: 600, color: "#ffffff", align: "center", lineHeight: 1.2 }) as unknown as NativeNode;

const s1 = frame("f1", "Welcome", 0, 0, 0);
const s2 = frame("f2", "Sign up", 600, 0, 1);
const s3 = frame("f3", "Done", 1200, 0, 2);
const three = [
  { frame: s1, children: [shape("b1", s1, "f2"), label("t1", s1, "Get started")] },
  { frame: s2, children: [shape("b2", s2, "f3")] },
  { frame: s3, children: [] },
];

describe("flowSheetLayout", () => {
  it("puts three iPhone screens in one row, wider than 3 × 393, with one numbered arrow per link", () => {
    const g = flowSheetLayout(three);
    expect(g.k).toBe(1);
    expect(g.width).toBeGreaterThan(3 * 393);
    expect(g.boxes.map((b) => b.frameId)).toEqual(["f1", "f2", "f3"]);
    expect(new Set(g.boxes.map((b) => b.y)).size).toBe(1);
    expect(g.links.map((l) => [l.index, l.fromFrameId, l.toFrameId])).toEqual([
      [1, "f1", "f2"],
      [2, "f2", "f3"],
    ]);
    // The arrow starts on the button's right edge (inside screen 1) and ends at screen 2's left edge.
    const [b1, b2] = g.boxes;
    expect(g.links[0]!.from.x).toBe(b1!.x + 32 + 329);
    expect(g.links[0]!.to.x).toBe(b2!.x);
  });

  it("stacks a state variant under its parent, not as a new column", () => {
    const v = frame("f1e", "Welcome · empty", 0, 1100, 1);
    const g = flowSheetLayout([three[0]!, { frame: v, children: [] }, { ...three[1]!, frame: { ...s2, page: 2 } }]);
    const [p, e, n] = g.boxes;
    expect(e!.x).toBe(p!.x);
    expect(e!.y).toBeGreaterThan(p!.y + p!.h);
    expect(n!.x).toBeGreaterThan(p!.x + p!.w);
  });

  it("wraps desktop screens into rows so the edge stays under the cap, at 1x and 2x", () => {
    const wide = Array.from({ length: 8 }, (_, i) => ({ frame: frame(`d${i}`, `Page ${i + 1}`, i * 1600, 0, i, { width: 1440, height: 900, presetId: "app-desktop", device: "desktop" }), children: [] }));
    for (const scale of [1, 2]) {
      const g = flowSheetLayout(wide, scale);
      expect(g.width * scale).toBeLessThanOrEqual(EXPORT_LIMITS.maxEdgePx);
      expect(g.height * scale).toBeLessThanOrEqual(EXPORT_LIMITS.maxEdgePx);
      expect(g.columns).toBeLessThan(8);
    }
  });

  it("draws a custom-size screen (no device) with the desktop bezel", () => {
    const c = frame("c1", "Custom", 0, 0, 0, { width: 600, height: 400, presetId: "custom", device: undefined });
    expect(flowSheetLayout([{ frame: c, children: [] }]).boxes[0]).toMatchObject({ bezel: 6, radius: 10 });
  });
});

describe("flowSheetHtml", () => {
  it("is a static page: no scripts, every screen, numbered arrows and a legend named after the button's text", () => {
    const html = flowSheetHtml({ title: "Onboarding <3>", screens: three, fonts: new Map() });
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("Onboarding &lt;3&gt;");
    expect(html.match(/data-screen=/g)).toHaveLength(3);
    expect(html.match(/data-arrow=/g)).toHaveLength(2);
    expect(html).toContain("Welcome: “Get started” goes to Sign up");
    expect(html).toContain("Sign up: “Button” goes to Done");
    expect(html).toContain("3 screens · 2 links");
    expect(html).toContain(FLOW_SHEET.arrow);
  });

  it("says so when there are no links", () => {
    const html = flowSheetHtml({ title: "Flow", screens: [{ frame: s1, children: [] }], fonts: new Map() });
    expect(html).toContain("No links yet.");
    expect(html).toContain("1 screen · 0 links");
  });
});
