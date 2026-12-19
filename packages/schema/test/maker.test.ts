import { describe, expect, it } from "vitest";
import {
  AGENT_ACTIVE_TOOL_NAMES, AGENT_TOOL_INPUTS, AGENT_TOOL_NAMES, APP_MAKER_TOOL_INPUTS, AdSpecSchema,
  ApplyRecipeInputSchema, BRAND_MAKER_TOOL_INPUTS, BrandKitRouteInputSchema, BrandKitSpecSchema, CANVAS_WRITE_TOOLS,
  CLIP_MAKER_PENDING, CLIP_MAKER_TOOL_INPUTS, ClipTimelineSchema, ExportFrameInputSchema, FRAME_PRESETS,
  FrameNodeSchema, LayerNodeSchema, MAKER_CANVAS_TOOLS, MAKER_TOOLS_PENDING, MAKER_TOOL_INPUTS, MAKE_TYPES,
  MOTION_MAKER_TOOL_INPUTS, MOTION_PRESETS, MakeSchema, NodeAnimSchema, NodePlanSchema, ProvenanceSchema,
  REST_POSE, RecipeOpSchema, SAVED_KIND, SITE_DEVICES, STORYBOARD_MAKER_TOOL_INPUTS, SaveClipInputSchema,
  SiteEditInputSchema, StylePatchSchema, TextNodeSchema, clipLayout, clipSourceKey, cubicBezier, ease, fadeSeconds,
  isRenderActive, isSheetOutput, makeRights, poseAt, presetSteps, textStrokeAdjustment, unreviewedRights,
  type AnimStep, type Rights,
} from "../src";
import { bad, ok, placed } from "./_helpers";

const owned: Rights = { ...unreviewedRights("2026-12-07"), use: "owned", commercialUse: true };
const open: Rights = { ...unreviewedRights("2026-12-07"), use: "open-licence", commercialUse: true };
const step = (s: Partial<AnimStep>): AnimStep => ({ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear", ...s });

describe("maker nodes, presets, makes and rights", () => {
  it("validates frames, text, layers, style patches and textStrokeAdjustment", () => {
    const f = placed({ type: "frame", makeType: "ad", presetId: "ad-portrait", width: 1080, height: 1350, background: "#0e0e0e", makeId: null, page: 0 });
    ok(FrameNodeSchema, f); bad(FrameNodeSchema, { ...f, width: 9000 }); bad(FrameNodeSchema, { ...f, makeType: "poster" });

    const t = placed({ type: "text", parentId: "f1", text: "Hello", fontFamily: "Inter", fontItemId: null, fontSize: 48, fontWeight: 600, fontStyle: "normal", lineHeight: 1.2, letterSpacing: 0, color: "#fdfdfd", align: "left" });
    ok(TextNodeSchema, t); bad(TextNodeSchema, { ...t, parentId: null }); bad(TextNodeSchema, { ...t, color: "red" });

    const l = placed({ type: "layer", parentId: "f1", itemId: "u_1", itemKind: "image", part: null, mediaKind: "image", fit: "cover", role: "background" });
    ok(LayerNodeSchema, { ...l, media: { root: "store", path: "uploads/u_1.png" } });
    bad(LayerNodeSchema, { ...l, media: { root: "remote", url: "https://example.com/a.png" } });
    ok(StylePatchSchema, { fontSize: 32, color: "#ffffff" }); bad(StylePatchSchema, { onclick: "x" });

    expect(textStrokeAdjustment({ stroke: null, strokeWidth: 0, noFill: false }, { noFill: true })).toEqual({ noFill: false });
    expect(textStrokeAdjustment({ stroke: null, strokeWidth: 2, noFill: false }, { noFill: true })).toEqual({ noFill: false });
    expect(textStrokeAdjustment({}, { noFill: true })).toEqual({ noFill: false });
    expect(textStrokeAdjustment({ stroke: "#FF6600", strokeWidth: 2, noFill: false }, { noFill: true })).toBeUndefined();
    expect(textStrokeAdjustment({ stroke: null, strokeWidth: 0, noFill: false }, { noFill: true, stroke: "#FF6600" })).toEqual({ strokeWidth: 1 });
  });

  it("checks presets, makes, rights, provenance and maker tools", () => {
    expect(FRAME_PRESETS.filter((p) => p.makeType === "ad").map((p) => `${p.width}x${p.height}`)).toEqual(["1080x1080", "1080x1350", "1080x1920", "1200x628", "1920x1080"]);
    expect(SITE_DEVICES.map((d) => d.width)).toEqual([1440, 820, 390]);
    expect(SAVED_KIND).toEqual({ ad: "image", "brand-kit": "design-kit", site: "site-template", clip: "video", board: "image", storyboard: "image", "app-screen": "image", motion: "video" });

    const m = { id: `m_${"a".repeat(32)}`, canvasId: "main", frameId: "f1", makeType: "ad", title: "Ad", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [{ itemId: "x", part: null, role: "background" }], spec: null, createdAt: "t", updatedAt: "t" };
    ok(MakeSchema, m); bad(MakeSchema, { ...m, id: "m_1" });

    expect(makeRights([], "d").use).toBe("owned");
    expect(makeRights([{ itemId: "a", rights: owned }, { itemId: "b", rights: open }], "d").use).toBe("owned");
    const r = makeRights([{ itemId: "a", rights: owned }, { itemId: "lib1", rights: unreviewedRights("d") }], "d");
    expect([r.use, r.commercialUse]).toEqual(["educational", false]); expect(r.note).toContain("lib1");
    expect(makeRights([{ itemId: "c", rights: { ...open, commercialUse: false } }], "d").use).toBe("educational");
    const rr = makeRights([{ itemId: "u_remix", rights: { ...owned, commercialUse: false, basis: "user-generated" } }, { itemId: "a", rights: owned }], "d");
    expect([rr.use, rr.commercialUse]).toEqual(["educational", false]); expect(rr.note).toContain("1 source item(s) do not allow commercial use (u_remix)");

    const p = { origin: "user", source: "stash-studio", sourceUrl: null, packetPath: null, packetType: null, run: null, derivedFrom: null, sourceMeta: {} };
    ok(ProvenanceSchema, p); ok(ProvenanceSchema, { ...p, madeFrom: [{ itemId: "a", part: null, role: "font" }] });
    bad(ProvenanceSchema, { ...p, madeFrom: [{ itemId: "a", part: null, role: "boss" }] });

    for (const n of Object.keys(MAKER_TOOL_INPUTS)) {
      expect(AGENT_TOOL_NAMES).toContain(n);
      bad(AGENT_TOOL_INPUTS[n as keyof typeof AGENT_TOOL_INPUTS], { __extra: 1 });
    }
    for (const n of MAKER_TOOLS_PENDING) expect(AGENT_ACTIVE_TOOL_NAMES).not.toContain(n);
    for (const n of MAKER_CANVAS_TOOLS) expect(CANVAS_WRITE_TOOLS).toContain(n);
    expect(MAKER_CANVAS_TOOLS).not.toContain("get_facets");
    expect(MAKER_TOOLS_PENDING).not.toContain("search_web_references");
    expect(AGENT_ACTIVE_TOOL_NAMES).toContain("search_web_references");

    ok(SiteEditInputSchema, { rev: 1, edits: [{ op: "text", page: "index", stashId: "s1a", text: "Hi" }] });
    bad(SiteEditInputSchema, { rev: 1, edits: [{ op: "attr", page: "index", stashId: "s1a", name: "onclick", value: "x" }] });
    const webRef = AGENT_TOOL_INPUTS.search_web_references;
    ok(webRef, { q: "x", color: "#ff0000" }); ok(webRef, { q: "x", color: "#FF00AA" });
    for (const color of ["#ff000080", "#f00", "ff0000", "#ff00zz"]) bad(webRef, { q: "x", color }, color);
  });
});

describe("brand kit, ad and clip schemas", () => {
  it("validates brand kit specs, route actions, ad specs, node plans and tool inputs", () => {
    const spec = {
      name: "Ember", palette: [{ name: "Background", hex: "#F5F2EC", role: "background" }, { name: "Text", hex: "#111111", role: "text" }],
      typefaces: [{ role: "display", family: "Geist", fontItemId: null, weights: [700] }], baseSize: 16, scaleRatio: 1.25, radius: 12, sourceItemIds: [],
    };
    expect(BrandKitSpecSchema.parse(spec)).toMatchObject({ assets: [], voice: [] });
    bad(BrandKitSpecSchema, { ...spec, palette: [{ name: "<b>x</b>", hex: "#000000", role: "text" }, spec.palette[0]] });
    bad(BrandKitSpecSchema, { ...spec, typefaces: [{ role: "display", family: 'Geist"; } body { x', fontItemId: null, weights: [400] }] });
    bad(BrandKitSpecSchema, { ...spec, voice: ["ok", "line\nbreak"] });
    const asset = { itemId: "a", part: null, role: "logo", itemKind: "image", title: "a", media: { root: "remote", url: "https://x.test/a.png" }, mediaKind: "image", width: null, height: null };
    bad(BrandKitSpecSchema, { ...spec, assets: [asset] });
    ok(BrandKitSpecSchema, { ...spec, assets: [{ ...asset, media: { root: "library", path: "a.png" } }] });

    expect(BrandKitRouteInputSchema.parse({ action: "derive", name: "X" })).toMatchObject({ sourceItemIds: [] });
    ok(BrandKitRouteInputSchema, { action: "write", spec: BrandKitSpecSchema.parse(spec) });
    ok(BrandKitRouteInputSchema, { action: "compose-ad", width: 1080, height: 1080, headline: "Hi", templateId: "split" });
    bad(BrandKitRouteInputSchema, { action: "drop" });
    expect(AdSpecSchema.parse({ templateId: "poster", headline: "Hi", colors: { background: "#000000", text: "#ffffff", accent: "#ff0000", onAccent: "#000000" }, font: { family: "Inter Variable", fontItemId: null } }))
      .toMatchObject({ subline: "", cta: "", background: null, components: [], brandMakeId: null });
    ok(NodePlanSchema, { slot: "s", type: "swatch", x: 0, y: 0, width: 10, height: 10, hex: "#000000", label: null, swatchRole: null });
    bad(NodePlanSchema, { slot: "s", type: "swatch", x: 0, y: 0, width: 0, height: 10, hex: "#000000", label: null, swatchRole: null });
    ok(BRAND_MAKER_TOOL_INPUTS.compose_ad, { presetId: "ad-square", headline: "Hi", templateId: "inset" });
    bad(BRAND_MAKER_TOOL_INPUTS.make_brand_kit, { name: "K", palette: ["#000000"] });
  });

  it("validates clip timeline, layout, recipes, helpers and tool inputs", () => {
    const seg = (id: string, durationS: number, extra: Record<string, unknown> = {}) => ({ id, itemId: "it_x", part: null, inS: 0, durationS, fit: "cover", ...extra });
    const base = { width: 1280, height: 720, fps: 30, background: "#000000", segments: [seg("a", 2)], overlays: [] };
    expect(ClipTimelineSchema.parse(base).segments[0]).toMatchObject({ transition: "cut", muted: true });
    for (const patch of [
      { width: 1281 }, { segments: [seg("a", 40), seg("b", 21)] }, { segments: [seg("a", 1), seg("a", 1)] },
      { overlays: [{ id: "o", text: "t", startS: 2, endS: 1, fontItemId: null, fontSize: 20, color: "#ffffff", position: "top" }] },
      { segments: [seg("a", 0.1)] }, { fps: 60 },
    ]) bad(ClipTimelineSchema, { ...base, ...patch });

    expect(fadeSeconds(4, 0.6)).toBeCloseTo(0.3);
    const layout = clipLayout(ClipTimelineSchema.parse({ ...base, segments: [seg("a", 2), seg("b", 1.5, { transition: "fade" }), seg("c", 3)] }));
    expect(layout.totalS).toBeCloseTo(6);
    expect(layout.segments.map((s) => [s.startS, s.endS, s.fadeS])).toEqual([[0, 2, 0], [1.5, 3, 0.5], [3, 6, 0]]);
    expect(clipLayout(ClipTimelineSchema.parse({ ...base, segments: [seg("a", 2, { transition: "fade" })] })).totalS).toBe(2);

    ok(SaveClipInputSchema, { rev: 0, timeline: base });
    bad(SaveClipInputSchema, { rev: -1, timeline: base }); bad(SaveClipInputSchema, { rev: 0, timeline: base, extra: 1 });
    bad(ApplyRecipeInputSchema, { itemId: "u_1", stepIndexes: [0, 100] });
    bad(RecipeOpSchema, { op: "set_duration", seconds: 11 }); bad(RecipeOpSchema, { op: "run_shell", cmd: "x" });
    bad(RecipeOpSchema, { op: "add_caption", text: "x".repeat(121), position: "bottom" });
    expect([clipSourceKey({ itemId: "a", part: "assets[1]" }), clipSourceKey({ itemId: "a" })]).toEqual(["a#assets[1]", "a#"]);
    expect([isRenderActive({ status: "running" }), isRenderActive({ status: "failed" }), isRenderActive(null)]).toEqual([true, false, false]);
    expect(CLIP_MAKER_PENDING).toEqual([]);
    const clipOk = { presetId: "clip-vertical", segments: [{ itemId: "it_x", durationS: 2 }] };
    ok(CLIP_MAKER_TOOL_INPUTS.make_clip, clipOk);
    bad(CLIP_MAKER_TOOL_INPUTS.make_clip, { ...clipOk, presetId: "ig-post" });
    bad(CLIP_MAKER_TOOL_INPUTS.make_clip, { ...clipOk, segments: [] });
  });
});

describe("motion, storyboard and app make types", () => {
  it("computes poses, easing and presets accurately", () => {
    expect(poseAt(undefined, 1)).toEqual(REST_POSE); expect(poseAt([], 1)).toEqual(REST_POSE);
    const steps = [step({ t: 1, dur: 2, from: 0, to: 1 }), step({ prop: "x", t: 0, dur: 1, from: -100, to: 0 })];
    expect(poseAt(steps, 0.5)).toMatchObject({ opacity: 0, x: -50, y: 0, scale: 1, rotate: 0 });
    expect(poseAt(steps, 2).opacity).toBeCloseTo(0.5);
    expect(poseAt(steps, 9)).toMatchObject({ opacity: 1, x: 0 });
    const seq = [step({ t: 0, dur: 0.5, from: 0, to: 1 }), step({ t: 2, dur: 1, from: 1, to: 0 })];
    expect([poseAt(seq, 1).opacity, poseAt(seq, 3).opacity]).toEqual([1, 0]);
    expect(poseAt(seq, 2.5).opacity).toBeCloseTo(0.5);

    expect(ease("linear", 0.3)).toBeCloseTo(0.3);
    expect(cubicBezier(0.42, 0, 0.58, 1, 0.5)).toBeCloseTo(0.5);
    expect(ease("easeOutExpo", 0.5)).toBeGreaterThan(0.85);
    expect(ease("easeIn", 0.5)).toBeLessThan(0.5);
    expect(Math.max(...[0.5, 0.6, 0.7, 0.8].map((p) => ease("backOut", p)))).toBeGreaterThan(1);
    expect(poseAt([step({ ease: "easeOutExpo" })], 0.5).opacity).toBeCloseTo(ease("easeOutExpo", 0.5));

    for (const p of MOTION_PRESETS) ok(NodeAnimSchema, presetSteps(p));
    expect([presetSteps("stagger-fade", { index: 2 })[0]!.t, presetSteps("fade-up", { index: 3, stagger: 0.15 })[0]!.t, presetSteps("fade-up", { index: 3 })[0]!.t]).toEqual([0.2, 0.45, 0]);
    expect([poseAt(presetSteps("hold-then-cut"), 0.2).opacity, poseAt(presetSteps("hold-then-cut"), 0.5).opacity]).toEqual([0, 1]);
    for (const badAnim of [[step({ to: 1.5 })], [step({ prop: "scale", to: 9 })], [{ ...step({}), prop: "skew" }], [{ ...step({}), target: "n" }], Array.from({ length: 25 }, () => step({}))])
      bad(NodeAnimSchema, badAnim);
  });

  it("validates wave-3 make types, tool inputs and sheet exports", () => {
    expect(MAKE_TYPES).toEqual(expect.arrayContaining(["storyboard", "app-screen", "motion"]));
    for (const t of ["storyboard", "app-screen", "motion"] as const) expect(FRAME_PRESETS.some((p) => p.makeType === t)).toBe(true);
    expect(new Set(MAKER_TOOLS_PENDING).size).toBe(MAKER_TOOLS_PENDING.length);

    const A = MOTION_MAKER_TOOL_INPUTS.animate_nodes;
    const id = "0192f0a0-0000-7000-8000-000000000001";
    ok(A, { frameId: id, set: [{ nodeId: id, steps: [step({})] }] });
    ok(A, { frameId: id, preset: "fade-up", nodeIds: [id], stagger: 0.1 });
    bad(A, { frameId: id }); bad(A, { frameId: id, preset: "fade-up" });
    bad(A, { frameId: id, set: [{ nodeId: id, steps: [step({})] }], preset: "fade-up", nodeIds: [id] });

    const S = STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard;
    ok(S, { title: "T", presetId: "sb-wide", shots: [{ caption: "a" }] });
    bad(S, { title: "T", presetId: "ad-square", shots: [{ caption: "a" }] });
    bad(S, { title: "T", presetId: "sb-wide", shots: Array.from({ length: 5 }, () => ({ caption: "a", durationS: 15 })) });
    ok(APP_MAKER_TOOL_INPUTS.make_app_screens, { title: "T", presetId: "app-iphone", screens: [{ name: "Home" }] });
    bad(APP_MAKER_TOOL_INPUTS.make_app_screens, { title: "T", presetId: "sb-wide", screens: [{ name: "Home" }] });

    expect(ExportFrameInputSchema.parse({ format: "png", frameId: "f1", t: 0.5 })).toMatchObject({ frameId: "f1", t: 0.5 });
    bad(ExportFrameInputSchema, { format: "png", t: 16 });
    const out = (path: string) => ({ kind: "png", media: { root: "store", path } }) as never;
    expect([isSheetOutput(out("makes/m/sheet-contact-1.png")), isSheetOutput(out("makes/m/frame-1.png")), isSheetOutput(out("makes/sheet-dir/frame-1.png"))]).toEqual([true, false, false]);
  });
});
