import { describe, expect, it } from "vitest";
import {
  ChatEventSchema,
  ChatMessageSchema,
  DirectionSchema,
  GENUI_SOURCE_MAX,
  GenPanelSchema,
  LivePanelNodeSchema,
  MAKER_TOOL_INPUTS,
  SCROLL_ALLOWED_ATTRS,
  SitePlanSchema,
  SiteSpecSchema,
  WebRefSetSchema,
  isMakerNodeType,
  scrollAttrOk,
} from "../src";

const source = 'root = Palette(["#0E0E0E", "#F2EFE8"])';
const panel = { libraryId: "chat", version: 1, source };

describe("generated UI schemas (wave 0)", () => {
  it("parses a panel chat event and keeps it in a stored message", () => {
    const e = ChatEventSchema.parse({ type: "panel", ...panel });
    expect(e).toEqual({ type: "panel", ...panel });
    expect(ChatEventSchema.safeParse({ type: "panel", ...panel, libraryId: "Chat!" }).success).toBe(false);
    expect(ChatEventSchema.safeParse({ type: "panel", ...panel, version: 0 }).success).toBe(false);
    expect(ChatEventSchema.safeParse({ type: "panel", ...panel, source: "" }).success).toBe(false);
    expect(ChatEventSchema.safeParse({ type: "panel", ...panel, source: "x".repeat(GENUI_SOURCE_MAX + 1) }).success).toBe(false);
    const m = ChatMessageSchema.safeParse({ id: "m1", conversationId: "c1", role: "assistant", text: "", events: [e], context: null, createdAt: "2026-12-08T00:00:00Z" });
    expect(m.success).toBe(true);
  });

  it("parses a GenPanel with targets and a small typed state map", () => {
    const p = GenPanelSchema.parse({ ...panel, targetIds: ["f1", "f2"], state: { headline: "Hi", count: 3, on: true, hexes: ["#000000"], none: null } });
    expect(p.targetIds).toEqual(["f1", "f2"]);
    expect(GenPanelSchema.safeParse({ ...panel, targetIds: [], state: { nested: { a: 1 } } }).success).toBe(false);
    expect(GenPanelSchema.safeParse({ ...panel, targetIds: [], state: { "bad key": 1 } }).success).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, i]));
    expect(GenPanelSchema.safeParse({ ...panel, targetIds: [], state: many }).success).toBe(false);
    expect(GenPanelSchema.safeParse({ ...panel, targetIds: [], state: {}, html: "<b>" }).success).toBe(false);
  });

  it("parses a live-panel node, which is not a maker node", () => {
    const node = {
      id: "lp1", type: "live-panel", name: "Campaign", orderIndex: "a0", parentId: null,
      left: 0, top: 0, width: 320, height: 240, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false,
      ...panel, targetIds: ["f1"], state: {},
    };
    expect(LivePanelNodeSchema.safeParse(node).success).toBe(true);
    expect(LivePanelNodeSchema.safeParse({ ...node, source: undefined }).success).toBe(false);
    expect(isMakerNodeType("live-panel")).toBe(false);
  });
});

describe("site mode and scroll attributes (wave 0)", () => {
  const spec = { title: "S", palette: [], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ name: "A", html: "<p>x</p>" }] }] };

  it("defaults mode to static and accepts scroll", () => {
    expect(SiteSpecSchema.parse(spec).mode).toBe("static");
    expect(SiteSpecSchema.parse({ ...spec, mode: "scroll" }).mode).toBe("scroll");
    expect(SiteSpecSchema.safeParse({ ...spec, mode: "script" }).success).toBe(false);
    expect(SitePlanSchema.parse({}).mode).toBe("static");
    expect(SitePlanSchema.parse({ mode: "scroll" }).mode).toBe("scroll");
  });

  it("checks scroll attribute values and keeps URL attributes out", () => {
    expect(scrollAttrOk("data-sc-act", "pin")).toBe(true);
    expect(scrollAttrOk("data-sc-act", "javascript:x")).toBe(false);
    expect(scrollAttrOk("data-sc-span", "2.5")).toBe(true);
    expect(scrollAttrOk("data-sc-span", "99")).toBe(false);
    expect(scrollAttrOk("data-sc-cue", "0.1 0.5")).toBe(true);
    // from [to [rampIn [rampOut]]]: the runtime reads four numbers (dock intent, audit F3).
    expect(scrollAttrOk("data-sc-cue", "0.1 0.5 0.6 0.9")).toBe(true);
    expect(scrollAttrOk("data-sc-cue", "0.1 0.5 0.6 0.9 0.2")).toBe(false);
    expect(scrollAttrOk("data-sc-count", "0 4200")).toBe(true);
    expect(scrollAttrOk("data-sc-drift", "#07090c")).toBe(true);
    expect(scrollAttrOk("data-sc-drift", "red")).toBe(false);
    expect(scrollAttrOk("data-sc-in", "")).toBe(true);
    expect(scrollAttrOk("data-sc-in", "yes")).toBe(false);
    for (const n of ["data-sc-sequence", "data-sc-src", "data-sc-src-mobile", "data-sc-mode", "onclick", "toString"]) {
      expect(scrollAttrOk(n, "")).toBe(false);
      expect(Object.hasOwn(SCROLL_ALLOWED_ATTRS, n)).toBe(false);
    }
  });
});

describe("inspiration schemas (wave 0)", () => {
  it("widens the web-reference source and keeps q-only tool input valid", () => {
    const set = { id: "wr_0123456789abcdef", source: "inspo", q: "editorial", used: "latest", createdAt: "x", results: [], coverage: "approximate" };
    expect(WebRefSetSchema.safeParse(set).success).toBe(true);
    expect(WebRefSetSchema.safeParse({ ...set, source: "21st" }).success).toBe(true);
    expect(WebRefSetSchema.safeParse({ ...set, source: "dribbble" }).success).toBe(false);
    const input = MAKER_TOOL_INPUTS.search_web_references;
    // 21st.dev runs only from the Direction panel: the agent's search tool does not take it.
    expect(input.safeParse({ q: "portfolio", source: "21st" }).success).toBe(false);
    expect(input.safeParse({ q: "portfolio" }).success).toBe(true);
    expect(input.safeParse({ q: "portfolio", source: "awwwards", award: "soty", tags: ["webgl"], color: "#0E0E0E", technology: "three.js", kind: "site" }).success).toBe(true);
    expect(input.safeParse({ q: "portfolio", url: "https://x" }).success).toBe(false);
    expect(input.safeParse({ q: "portfolio", award: "best" }).success).toBe(false);
  });

  it("parses a direction record that cites its references", () => {
    const d = { title: "Quiet editorial", palette: ["#0E0E0E", "#F2EFE8"], fontItemId: null, structure: "editorial-index", referenceIds: ["i1", "i2"] };
    expect(DirectionSchema.safeParse(d).success).toBe(true);
    expect(DirectionSchema.safeParse({ ...d, referenceIds: [] }).success).toBe(false);
    expect(DirectionSchema.safeParse({ ...d, palette: ["red"] }).success).toBe(false);
  });
});
