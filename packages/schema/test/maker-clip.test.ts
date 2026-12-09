import { describe, expect, it } from "vitest";
import {
  ApplyRecipeInputSchema,
  CLIP_MAKER_PENDING,
  CLIP_MAKER_TOOL_INPUTS,
  ClipTimelineSchema,
  RecipeOpSchema,
  SaveClipInputSchema,
  clipLayout,
  clipSourceKey,
  fadeSeconds,
  isRenderActive,
} from "../src";

const seg = (id: string, durationS: number, extra: Record<string, unknown> = {}) => ({ id, itemId: "it_x", part: null, inS: 0, durationS, fit: "cover", ...extra });
const base = { width: 1280, height: 720, fps: 30, background: "#000000", segments: [seg("a", 2)], overlays: [] };

describe("clip timeline schema", () => {
  it("defaults transition to cut and muted to true", () => {
    const t = ClipTimelineSchema.parse(base);
    expect(t.segments[0]).toMatchObject({ transition: "cut", muted: true });
  });

  it("rejects odd sizes, over-long clips, duplicate ids and backwards overlays", () => {
    expect(ClipTimelineSchema.safeParse({ ...base, width: 1281 }).success).toBe(false);
    expect(ClipTimelineSchema.safeParse({ ...base, segments: [seg("a", 40), seg("b", 21)] }).success).toBe(false);
    expect(ClipTimelineSchema.safeParse({ ...base, segments: [seg("a", 1), seg("a", 1)] }).success).toBe(false);
    const ov = { id: "o", text: "t", startS: 2, endS: 1, fontItemId: null, fontSize: 20, color: "#ffffff", position: "top" };
    expect(ClipTimelineSchema.safeParse({ ...base, overlays: [ov] }).success).toBe(false);
    expect(ClipTimelineSchema.safeParse({ ...base, segments: [seg("a", 0.1)] }).success).toBe(false);
    expect(ClipTimelineSchema.safeParse({ ...base, fps: 60 }).success).toBe(false);
  });

  it("lays out cuts and fades the same way the renderer does", () => {
    expect(fadeSeconds(4, 0.6)).toBeCloseTo(0.3);
    const t = ClipTimelineSchema.parse({ ...base, segments: [seg("a", 2), seg("b", 1.5, { transition: "fade" }), seg("c", 3)] });
    const l = clipLayout(t);
    expect(l.totalS).toBeCloseTo(6);
    expect(l.segments.map((s) => [s.startS, s.endS, s.fadeS])).toEqual([
      [0, 2, 0],
      [1.5, 3, 0.5],
      [3, 6, 0],
    ]);
    // a fade on the first segment means nothing
    expect(clipLayout(ClipTimelineSchema.parse({ ...base, segments: [seg("a", 2, { transition: "fade" })] })).totalS).toBe(2);
  });

  it("checks save and recipe inputs strictly", () => {
    expect(SaveClipInputSchema.safeParse({ rev: 0, timeline: base }).success).toBe(true);
    expect(SaveClipInputSchema.safeParse({ rev: -1, timeline: base }).success).toBe(false);
    expect(SaveClipInputSchema.safeParse({ rev: 0, timeline: base, extra: 1 }).success).toBe(false);
    expect(ApplyRecipeInputSchema.safeParse({ itemId: "u_1", stepIndexes: [0, 100] }).success).toBe(false);
    expect(RecipeOpSchema.safeParse({ op: "set_duration", seconds: 11 }).success).toBe(false);
    expect(RecipeOpSchema.safeParse({ op: "run_shell", cmd: "x" }).success).toBe(false);
    expect(RecipeOpSchema.safeParse({ op: "add_caption", text: "x".repeat(121), position: "bottom" }).success).toBe(false);
  });

  it("small helpers", () => {
    expect(clipSourceKey({ itemId: "a", part: "assets[1]" })).toBe("a#assets[1]");
    expect(clipSourceKey({ itemId: "a" })).toBe("a#");
    expect(isRenderActive({ status: "running" })).toBe(true);
    expect(isRenderActive({ status: "failed" })).toBe(false);
    expect(isRenderActive(null)).toBe(false);
  });
});

describe("clip agent tool inputs", () => {
  it("are all built", () => expect(CLIP_MAKER_PENDING).toEqual([]));

  it("make_clip takes clip presets only", () => {
    const ok = { presetId: "clip-vertical", segments: [{ itemId: "it_x", durationS: 2 }] };
    expect(CLIP_MAKER_TOOL_INPUTS.make_clip.safeParse(ok).success).toBe(true);
    expect(CLIP_MAKER_TOOL_INPUTS.make_clip.safeParse({ ...ok, presetId: "ig-post" }).success).toBe(false);
    expect(CLIP_MAKER_TOOL_INPUTS.make_clip.safeParse({ ...ok, segments: [] }).success).toBe(false);
  });
});
