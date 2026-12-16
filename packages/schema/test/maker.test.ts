import { describe, expect, it } from "vitest";
import {
  AGENT_ACTIVE_TOOL_NAMES,
  AGENT_TOOL_INPUTS,
  AGENT_TOOL_NAMES,
  AgentContextSchema,
  CANVAS_WRITE_TOOLS,
  ClipTimelineSchema,
  FRAME_PRESETS,
  FrameNodeSchema,
  LayerNodeSchema,
  MAKER_CANVAS_TOOLS,
  MAKER_TOOLS_PENDING,
  MAKER_TOOL_INPUTS,
  MakeSchema,
  ProvenanceSchema,
  SAVED_KIND,
  SITE_DEVICES,
  SiteEditInputSchema,
  StylePatchSchema,
  TextNodeSchema,
  makeRights,
  unreviewedRights,
  type Rights,
} from "../src";

const base = { id: "n1", name: "n", orderIndex: "a0", left: 0, top: 0, width: 100, height: 50, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false };
const owned: Rights = { ...unreviewedRights("2026-12-07"), use: "owned", commercialUse: true };
const open: Rights = { ...unreviewedRights("2026-12-07"), use: "open-licence", commercialUse: true };

describe("maker nodes", () => {
  it("parses a frame and refuses a frame past the edge limit", () => {
    const f = { ...base, type: "frame", parentId: null, makeType: "ad", presetId: "ad-portrait", width: 1080, height: 1350, background: "#0e0e0e", makeId: null, page: 0 };
    expect(FrameNodeSchema.safeParse(f).success).toBe(true);
    expect(FrameNodeSchema.safeParse({ ...f, width: 9000 }).success).toBe(false);
    expect(FrameNodeSchema.safeParse({ ...f, makeType: "poster" }).success).toBe(false);
  });

  it("a text node needs a frame parent and a hex colour", () => {
    const t = {
      ...base, type: "text", parentId: "f1", text: "Hello", fontFamily: "Inter", fontItemId: null, fontSize: 48, fontWeight: 600,
      fontStyle: "normal", lineHeight: 1.2, letterSpacing: 0, color: "#fdfdfd", align: "left",
    };
    expect(TextNodeSchema.safeParse(t).success).toBe(true);
    expect(TextNodeSchema.safeParse({ ...t, parentId: null }).success).toBe(false);
    expect(TextNodeSchema.safeParse({ ...t, color: "red" }).success).toBe(false);
  });

  it("a layer refuses remote media (export never fetches the network)", () => {
    const l = { ...base, type: "layer", parentId: "f1", itemId: "u_1", itemKind: "image", part: null, mediaKind: "image", fit: "cover", role: "background" };
    expect(LayerNodeSchema.safeParse({ ...l, media: { root: "store", path: "uploads/u_1.png" } }).success).toBe(true);
    expect(LayerNodeSchema.safeParse({ ...l, media: { root: "remote", url: "https://example.com/a.png" } }).success).toBe(false);
  });

  it("style patches are strict", () => {
    expect(StylePatchSchema.safeParse({ fontSize: 32, color: "#ffffff" }).success).toBe(true);
    expect(StylePatchSchema.safeParse({ onclick: "x" }).success).toBe(false);
  });
});

describe("presets and makes", () => {
  it("has the plan's sizes and the three site devices", () => {
    const sizes = FRAME_PRESETS.filter((p) => p.makeType === "ad").map((p) => `${p.width}x${p.height}`);
    expect(sizes).toEqual(["1080x1080", "1080x1350", "1080x1920", "1200x628", "1920x1080"]);
    expect(SITE_DEVICES.map((d) => d.width)).toEqual([1440, 820, 390]);
    expect(SAVED_KIND).toEqual({ ad: "image", "brand-kit": "design-kit", site: "site-template", clip: "video", board: "image", storyboard: "image", "app-screen": "image", motion: "video" });
  });

  it("a make record parses", () => {
    const m = {
      id: `m_${"a".repeat(32)}`, canvasId: "main", frameId: "f1", makeType: "ad", title: "Ad", status: "draft", itemId: null, rev: 0,
      outputs: [], madeFrom: [{ itemId: "x", part: null, role: "background" }], spec: null, createdAt: "t", updatedAt: "t",
    };
    expect(MakeSchema.safeParse(m).success).toBe(true);
    expect(MakeSchema.safeParse({ ...m, id: "m_1" }).success).toBe(false);
  });

  it("rights: owned only when every source allows it", () => {
    expect(makeRights([], "d").use).toBe("owned");
    expect(makeRights([{ itemId: "a", rights: owned }, { itemId: "b", rights: open }], "d").use).toBe("owned");
    const r = makeRights([{ itemId: "a", rights: owned }, { itemId: "lib1", rights: unreviewedRights("d") }], "d");
    expect(r.use).toBe("educational");
    expect(r.commercialUse).toBe(false);
    expect(r.note).toContain("lib1");
    expect(makeRights([{ itemId: "c", rights: { ...open, commercialUse: false } }], "d").use).toBe("educational");
  });

  it("rights: an owned source without commercial use (a remix of a reference-only image) keeps the make reference-only", () => {
    const remix: Rights = { ...owned, commercialUse: false, basis: "user-generated" };
    const r = makeRights([{ itemId: "u_remix", rights: remix }, { itemId: "a", rights: owned }], "d");
    expect(r.use).toBe("educational");
    expect(r.commercialUse).toBe(false);
    expect(r.note).toContain("1 source item(s) do not allow commercial use (u_remix)");
  });

  it("provenance takes an optional madeFrom", () => {
    const p = { origin: "user", source: "stash-studio", sourceUrl: null, packetPath: null, packetType: null, run: null, derivedFrom: null, sourceMeta: {} };
    expect(ProvenanceSchema.safeParse(p).success).toBe(true);
    expect(ProvenanceSchema.safeParse({ ...p, madeFrom: [{ itemId: "a", part: null, role: "font" }] }).success).toBe(true);
    expect(ProvenanceSchema.safeParse({ ...p, madeFrom: [{ itemId: "a", part: null, role: "boss" }] }).success).toBe(false);
  });
});

describe("maker tools", () => {
  it("every maker tool is an agent tool with a strict input", () => {
    for (const n of Object.keys(MAKER_TOOL_INPUTS)) {
      expect(AGENT_TOOL_NAMES).toContain(n);
      expect(AGENT_TOOL_INPUTS[n as keyof typeof AGENT_TOOL_INPUTS].safeParse({ __extra: 1 }).success).toBe(false);
    }
  });

  it("pending tools are not active; canvas maker tools need canvas scope", () => {
    for (const n of MAKER_TOOLS_PENDING) expect(AGENT_ACTIVE_TOOL_NAMES).not.toContain(n);
    for (const n of MAKER_CANVAS_TOOLS) expect(CANVAS_WRITE_TOOLS).toContain(n);
    expect(MAKER_CANVAS_TOOLS).not.toContain("get_facets");
    expect(MAKER_TOOLS_PENDING).not.toContain("search_web_references");
    expect(AGENT_ACTIVE_TOOL_NAMES).toContain("search_web_references");
  });

  it("agent context carries picks with roles", () => {
    const c = AgentContextSchema.parse({ surface: "canvas", picks: [{ itemId: "a", role: "background" }, { itemId: "b", part: "assets[0]", role: "component" }] });
    expect(c.picks).toHaveLength(2);
    expect(AgentContextSchema.safeParse({ surface: "canvas", picks: [{ itemId: "a", role: "hero" }] }).success).toBe(false);
  });

  it("a clip timeline is capped at 60 s", () => {
    const seg = { id: "s", itemId: "a", inS: 0, durationS: 31, fit: "cover" };
    const t = { width: 1920, height: 1080, fps: 30, background: "#000000", segments: [seg], overlays: [] };
    expect(ClipTimelineSchema.safeParse(t).success).toBe(true);
    expect(ClipTimelineSchema.safeParse({ ...t, segments: [seg, { ...seg, id: "s2" }] }).success).toBe(false);
  });

  it("site edits name an element by data-stash-id and carry a rev", () => {
    expect(SiteEditInputSchema.safeParse({ rev: 1, edits: [{ op: "text", page: "index", stashId: "s1a", text: "Hi" }] }).success).toBe(true);
    expect(SiteEditInputSchema.safeParse({ rev: 1, edits: [{ op: "attr", page: "index", stashId: "s1a", name: "onclick", value: "x" }] }).success).toBe(false);
  });
});

describe("web-reference colour filter (review 1z W16)", () => {
  const input = AGENT_TOOL_INPUTS.search_web_references;
  it("takes #RRGGBB only: #RRGGBBAA and short forms are refused", () => {
    expect(input.safeParse({ q: "x", color: "#ff0000" }).success).toBe(true);
    expect(input.safeParse({ q: "x", color: "#FF00AA" }).success).toBe(true);
    for (const color of ["#ff000080", "#f00", "ff0000", "#ff00zz"]) expect(input.safeParse({ q: "x", color }).success, color).toBe(false);
  });
});

describe("textStrokeAdjustment (audit neon-pkg-schema-r1-2)", () => {
  it("does not keep noFill on text with no live stroke, since such text still renders filled", async () => {
    const { textStrokeAdjustment } = await import("../src/maker/nodes");
    expect(textStrokeAdjustment({ stroke: null, strokeWidth: 0, noFill: false }, { noFill: true })).toEqual({ noFill: false });
    expect(textStrokeAdjustment({ stroke: null, strokeWidth: 2, noFill: false }, { noFill: true })).toEqual({ noFill: false });
    expect(textStrokeAdjustment({}, { noFill: true })).toEqual({ noFill: false });
    expect(textStrokeAdjustment({ stroke: "#FF6600", strokeWidth: 2, noFill: false }, { noFill: true })).toBeUndefined();
    expect(textStrokeAdjustment({ stroke: null, strokeWidth: 0, noFill: false }, { noFill: true, stroke: "#FF6600" })).toEqual({ strokeWidth: 1 });
  });
});
