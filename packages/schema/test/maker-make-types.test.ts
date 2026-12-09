/** W3-0: motion steps and poses, presets, the wave-3 tool inputs and the sheet-output rule. */
import { describe, expect, it } from "vitest";
import {
  ExportFrameInputSchema,
  FRAME_PRESETS,
  MAKER_TOOLS_PENDING,
  MAKE_TYPES,
  MOTION_MAKER_TOOL_INPUTS,
  MOTION_PRESETS,
  NodeAnimSchema,
  REST_POSE,
  SAVED_KIND,
  STORYBOARD_MAKER_TOOL_INPUTS,
  APP_MAKER_TOOL_INPUTS,
  cubicBezier,
  ease,
  isSheetOutput,
  poseAt,
  presetSteps,
  type AnimStep,
} from "../src";

const step = (s: Partial<AnimStep>): AnimStep => ({ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear", ...s });

describe("poseAt", () => {
  it("is the rest pose with no steps", () => {
    expect(poseAt(undefined, 1)).toEqual(REST_POSE);
    expect(poseAt([], 1)).toEqual(REST_POSE);
  });

  it("holds the first from before a step, mixes inside it and holds to after it", () => {
    const steps = [step({ t: 1, dur: 2, from: 0, to: 1 }), step({ prop: "x", t: 0, dur: 1, from: -100, to: 0 })];
    expect(poseAt(steps, 0.5)).toMatchObject({ opacity: 0, x: -50, y: 0, scale: 1, rotate: 0 });
    expect(poseAt(steps, 2).opacity).toBeCloseTo(0.5);
    expect(poseAt(steps, 9)).toMatchObject({ opacity: 1, x: 0 });
  });

  it("takes the last step that has started, per prop", () => {
    const steps = [step({ t: 0, dur: 0.5, from: 0, to: 1 }), step({ t: 2, dur: 1, from: 1, to: 0 })];
    expect(poseAt(steps, 1)).toMatchObject({ opacity: 1 });
    expect(poseAt(steps, 2.5).opacity).toBeCloseTo(0.5);
    expect(poseAt(steps, 3)).toMatchObject({ opacity: 0 });
  });

  it("eases with the named cubic-bezier", () => {
    expect(ease("linear", 0.3)).toBeCloseTo(0.3);
    expect(cubicBezier(0.42, 0, 0.58, 1, 0.5)).toBeCloseTo(0.5);
    expect(ease("easeOutExpo", 0.5)).toBeGreaterThan(0.85);
    expect(ease("easeIn", 0.5)).toBeLessThan(0.5);
    // backOut overshoots past 1 before settling.
    expect(Math.max(...[0.5, 0.6, 0.7, 0.8].map((p) => ease("backOut", p)))).toBeGreaterThan(1);
    expect(poseAt([step({ ease: "easeOutExpo" })], 0.5).opacity).toBeCloseTo(ease("easeOutExpo", 0.5));
  });
});

describe("motion presets and steps", () => {
  it("every preset gives valid steps; stagger delays later nodes", () => {
    for (const p of MOTION_PRESETS) expect(NodeAnimSchema.safeParse(presetSteps(p)).success).toBe(true);
    expect(presetSteps("stagger-fade", { index: 2 })[0]!.t).toBe(0.2);
    expect(presetSteps("fade-up", { index: 3, stagger: 0.15 })[0]!.t).toBe(0.45);
    expect(presetSteps("fade-up", { index: 3 })[0]!.t).toBe(0);
    // hold-then-cut is hidden until the cut.
    expect(poseAt(presetSteps("hold-then-cut"), 0.2).opacity).toBe(0);
    expect(poseAt(presetSteps("hold-then-cut"), 0.5).opacity).toBe(1);
  });

  it("refuses values outside a prop's range and unknown props", () => {
    expect(NodeAnimSchema.safeParse([step({ to: 1.5 })]).success).toBe(false);
    expect(NodeAnimSchema.safeParse([step({ prop: "scale", to: 9 })]).success).toBe(false);
    expect(NodeAnimSchema.safeParse([{ ...step({}), prop: "skew" }]).success).toBe(false);
    expect(NodeAnimSchema.safeParse([{ ...step({}), target: "n" }]).success).toBe(false);
    expect(NodeAnimSchema.safeParse(Array.from({ length: 25 }, () => step({}))).success).toBe(false);
  });
});

describe("wave-3 make types and tool inputs", () => {
  it("adds the types, presets, saved kinds and pending tools", () => {
    expect(MAKE_TYPES).toEqual(expect.arrayContaining(["storyboard", "app-screen", "motion"]));
    for (const t of ["storyboard", "app-screen", "motion"] as const) expect(FRAME_PRESETS.some((p) => p.makeType === t)).toBe(true);
    expect(SAVED_KIND).toMatchObject({ storyboard: "image", "app-screen": "image", motion: "video" });
    // Each wave-3 builder removes its tools from the pending list when it builds them (CONTRACT): no fixed members.
    expect(new Set(MAKER_TOOLS_PENDING).size).toBe(MAKER_TOOLS_PENDING.length);
  });

  it("animate_nodes takes explicit steps or a preset over nodes, not both", () => {
    const A = MOTION_MAKER_TOOL_INPUTS.animate_nodes;
    const id = "0192f0a0-0000-7000-8000-000000000001";
    expect(A.safeParse({ frameId: id, set: [{ nodeId: id, steps: [step({})] }] }).success).toBe(true);
    expect(A.safeParse({ frameId: id, preset: "fade-up", nodeIds: [id], stagger: 0.1 }).success).toBe(true);
    expect(A.safeParse({ frameId: id }).success).toBe(false);
    expect(A.safeParse({ frameId: id, preset: "fade-up" }).success).toBe(false);
    expect(A.safeParse({ frameId: id, set: [{ nodeId: id, steps: [step({})] }], preset: "fade-up", nodeIds: [id] }).success).toBe(false);
  });

  it("storyboard and app tools keep to their presets and limits", () => {
    const S = STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard;
    expect(S.safeParse({ title: "T", presetId: "sb-wide", shots: [{ caption: "a" }] }).success).toBe(true);
    expect(S.safeParse({ title: "T", presetId: "ad-square", shots: [{ caption: "a" }] }).success).toBe(false);
    expect(S.safeParse({ title: "T", presetId: "sb-wide", shots: Array.from({ length: 5 }, () => ({ caption: "a", durationS: 15 })) }).success).toBe(false);
    const P = APP_MAKER_TOOL_INPUTS.make_app_screens;
    expect(P.safeParse({ title: "T", presetId: "app-iphone", screens: [{ name: "Home" }] }).success).toBe(true);
    expect(P.safeParse({ title: "T", presetId: "sb-wide", screens: [{ name: "Home" }] }).success).toBe(false);
  });

  it("export input takes a frame id and a time; a sheet is a sheet- prefixed png or pdf", () => {
    expect(ExportFrameInputSchema.parse({ format: "png", frameId: "f1", t: 0.5 })).toMatchObject({ frameId: "f1", t: 0.5 });
    expect(ExportFrameInputSchema.safeParse({ format: "png", t: 16 }).success).toBe(false);
    const out = (path: string) => ({ kind: "png", media: { root: "store", path } }) as never;
    expect(isSheetOutput(out("makes/m/sheet-contact-1.png"))).toBe(true);
    expect(isSheetOutput(out("makes/m/frame-1.png"))).toBe(false);
    expect(isSheetOutput(out("makes/sheet-dir/frame-1.png"))).toBe(false);
  });
});
