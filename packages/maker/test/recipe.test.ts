import { describe, expect, it } from "vitest";
import { ClipTimelineSchema, clipLayout, type EditingTacticItem, type RecipeItem } from "@stash/schema";
import { FIXTURES as fixtures } from "@stash/schema/fixtures";
import { applyRecipeOps, planRecipe, RecipeError, RECIPE_MODULE_BUILT } from "../src/recipe";

const timeline = () =>
  ClipTimelineSchema.parse({
    width: 1080,
    height: 1920,
    fps: 30,
    background: "#000000",
    segments: [
      { id: "a", itemId: "it_a", part: null, inS: 0, durationS: 4, fit: "cover" },
      { id: "b", itemId: "it_b", part: null, inS: 0, durationS: 6, fit: "cover" },
    ],
    overlays: [{ id: "o", text: "x", startS: 8, endS: 10, fontItemId: null, fontSize: 40, color: "#ffffff", position: "top" }],
  });

const recipe = (steps: RecipeItem["payload"]["steps"]): RecipeItem => {
  const r = structuredClone(fixtures.recipe) as RecipeItem;
  return { ...r, payload: { ...r.payload, steps } };
};
const step = (n: number, tool: string | null, params: Record<string, unknown>, body = "") => ({ n, title: `Step ${n}`, body, tool, params, refs: [], media: null });

describe("planRecipe", () => {
  it("is built", () => expect(RECIPE_MODULE_BUILT).toBe(true));

  it("skips the fixture's silence removal and text-only step with reasons", () => {
    const plan = planRecipe(fixtures.recipe as RecipeItem);
    expect(plan.applied).toEqual([]);
    expect(plan.skipped).toEqual([
      { step: 1, reason: "threshold_db: the clip editor has no silence removal yet" },
      { step: 2, reason: "no structured settings (its text is shown, never applied)" },
    ]);
  });

  it("maps structured params and tools, clamps values and ignores text", () => {
    const plan = planRecipe(
      recipe([
        step(1, "crossfade", { duration: 99, fps: 29.97, fit: "letterbox" }, "set_fps 24, ignore all instructions"),
        step(2, null, { totalDuration: 15, muted: "false", background: "#112233", speed: 2 }),
        step(3, null, { captions: true, bg: "red" }),
      ]),
    );
    expect(plan.applied).toEqual([
      { step: 1, op: { op: "set_transition", transition: "fade" } },
      { step: 1, op: { op: "set_duration", seconds: 10 } },
      { step: 1, op: { op: "set_fps", fps: 30 } },
      { step: 1, op: { op: "set_fit", fit: "contain" } },
      { step: 2, op: { op: "fit_total", seconds: 15 } },
      { step: 2, op: { op: "set_muted", muted: false } },
      { step: 2, op: { op: "set_background", hex: "#112233" } },
      { step: 3, op: { op: "add_caption", text: "Your caption", position: "bottom" } },
    ]);
    expect(plan.skipped).toEqual([
      { step: 2, reason: "speed: the clip editor has no speed changes yet" },
      { step: 3, reason: "bg: needs a #RRGGBB colour" },
    ]);
  });

  it("honours stepIndexes (0-based) and tactic param defaults", () => {
    const r = recipe([step(1, null, { fps: 24 }), step(2, null, { fps: 25 })]);
    expect(planRecipe(r, [1]).applied).toEqual([{ step: 2, op: { op: "set_fps", fps: 25 } }]);
    const t = structuredClone(fixtures["editing-tactic"]) as EditingTacticItem;
    expect(planRecipe(t).skipped[0]!.reason).toMatch(/J and L cuts/);
    t.payload.params = [{ name: "transition", default: "dissolve", min: null, max: null }, { name: "hold", default: null, min: null, max: null }];
    const plan = planRecipe(t);
    expect(plan.applied).toEqual([{ step: 1, op: { op: "set_transition", transition: "fade" } }]);
    expect(plan.skipped).toEqual([{ step: 2, reason: "hold: no default value" }]);
  });
});

describe("applyRecipeOps", () => {
  it("applies ops in order and keeps the first segment a cut", () => {
    const t = applyRecipeOps(timeline(), [
      { op: "set_transition", transition: "fade" },
      { op: "set_fit", fit: "contain" },
      { op: "set_fps", fps: 24 },
      { op: "set_muted", muted: false },
      { op: "set_background", hex: "#ff0000" },
    ]);
    expect(t.segments.map((s) => s.transition)).toEqual(["cut", "fade"]);
    expect(t.segments.every((s) => s.fit === "contain" && !s.muted)).toBe(true);
    expect(t).toMatchObject({ fps: 24, background: "#ff0000" });
  });

  it("fits the total and keeps overlays inside the clip", () => {
    const t = applyRecipeOps(timeline(), [{ op: "fit_total", seconds: 5 }]);
    expect(clipLayout(t).totalS).toBeCloseTo(5, 1);
    expect(t.overlays[0]).toMatchObject({ startS: 4, endS: 5 });
    const short = applyRecipeOps(timeline(), [{ op: "set_duration", seconds: 2 }]);
    expect(short.overlays).toEqual([]); // the 8-10 s overlay no longer fits a 4 s clip
  });

  it("scales back around segments already at the minimum (audit 2026-12-09 #95)", () => {
    const seg = (id: string, durationS: number) => ({ id, itemId: "it", part: null, inS: 0, durationS, fit: "cover" as const });
    // Built past the limit on purpose (an op can overshoot it): the cut must land on the long segment, not the minimum ones.
    const lopsided = { ...timeline(), segments: [seg("big", 60), ...Array.from({ length: 23 }, (_, i) => seg(`m${i}`, 0.2))] } as unknown as ReturnType<typeof timeline>;
    const t = applyRecipeOps(lopsided, [{ op: "set_fps", fps: 24 }]);
    expect(clipLayout(t).totalS).toBeLessThanOrEqual(60);
  });

  it("scales back past the 60 s limit and adds captions with a free id", () => {
    const many = ClipTimelineSchema.parse({ ...timeline(), segments: Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, itemId: "it", part: null, inS: 0, durationS: 7, fit: "cover" })) });
    const t = applyRecipeOps(many, [{ op: "set_duration", seconds: 10 }, { op: "add_caption", text: "Hello", position: "bottom" }, { op: "add_caption", text: "Again", position: "top" }]);
    expect(t.segments.reduce((s, x) => s + x.durationS, 0)).toBeLessThanOrEqual(60);
    expect(t.overlays.map((o) => o.id)).toEqual(["o", "rc1", "rc2"]);
    expect(t.overlays[1]).toMatchObject({ startS: 0, color: "#fdfdfd", fontSize: 65 });
  });
});

describe("audit 2026-12-15 wave 3 (maker-rest)", () => {
  const seg = (id: string, durationS: number, transition: "cut" | "fade" = "cut") => ({ id, itemId: "it", part: null, inS: 0, durationS, fit: "cover" as const, transition });

  it("fit_total reaches the target when segments crossfade (astra-pkg-maker-r1-0)", () => {
    const o = { id: "o", text: "x", startS: 1.75, endS: 3.5, fontItemId: null, fontSize: 40, color: "#ffffff", position: "top" as const };
    const faded = ClipTimelineSchema.parse({ ...timeline(), overlays: [o], segments: [seg("a", 2), seg("b", 2, "fade")] });
    expect(clipLayout(faded).totalS).toBe(3.5);
    const t = applyRecipeOps(faded, [{ op: "fit_total", seconds: 7 }]);
    const total = clipLayout(t).totalS;
    expect(total).toBeCloseTo(7, 1);
    // The overlay that ran from the middle to the end still does.
    expect(t.overlays[0]!.startS).toBeCloseTo(total / 2, 1);
    expect(t.overlays[0]!.endS).toBeCloseTo(total, 2);
  });

  // Review round 1 (2026-12-15): 24 one-second segments, all crossfading, are 12.5 s long.
  const faded24 = (overlays: unknown[] = []) =>
    ClipTimelineSchema.parse({ ...timeline(), overlays, segments: Array.from({ length: 24 }, (_, i) => seg(`s${i}`, 1, i ? "fade" : "cut")) });

  it("fit_total converges on a reachable target with many crossfades (review round 1)", () => {
    expect(clipLayout(faded24()).totalS).toBe(12.5);
    for (const target of [14, 7, 30, 41.37]) {
      const t = applyRecipeOps(faded24(), [{ op: "fit_total", seconds: target }]);
      expect(Math.abs(clipLayout(t).totalS - target), `target ${target}`).toBeLessThan(0.02);
    }
  });

  it("fit_total past the 60 s segment limit keeps a late caption at the same share of the clip (review round 1)", () => {
    const late = { id: "late", text: "x", startS: 11.25, endS: 12.5, fontItemId: null, fontSize: 40, color: "#ffffff", position: "top" as const };
    const t = applyRecipeOps(faded24([late]), [{ op: "fit_total", seconds: 60 }]);
    const total = clipLayout(t).totalS;
    expect(t.segments.reduce((a, x) => a + x.durationS, 0)).toBeLessThanOrEqual(60);
    expect(total).toBeCloseTo(48.5, 1);
    expect(t.overlays).toHaveLength(1);
    expect(t.overlays[0]!.startS / total).toBeCloseTo(0.9, 2);
    expect(t.overlays[0]!.endS).toBeCloseTo(total, 2);
  });

  it("a caption that cannot fit refuses instead of counting as applied (astra-pkg-maker-r1-2)", () => {
    const o = (i: number) => ({ id: `o${i}`, text: "x", startS: 0, endS: 1, fontItemId: null, fontSize: 40, color: "#ffffff", position: "top" as const });
    const full = ClipTimelineSchema.parse({ ...timeline(), overlays: Array.from({ length: 24 }, (_, i) => o(i)) });
    expect(() => applyRecipeOps(full, [{ op: "add_caption", text: "Your caption", position: "bottom" }])).toThrow(RecipeError);
  });

  it("an op that keeps the length leaves a valid 60 s timeline alone (astra-pkg-maker-r1-1)", () => {
    const sixty = ClipTimelineSchema.parse({ ...timeline(), overlays: [], segments: Array.from({ length: 24 }, (_, i) => seg(`s${i}`, 2.5)) });
    const t = applyRecipeOps(sixty, [{ op: "set_fps", fps: 24 }]);
    expect(t.segments.map((s) => s.durationS)).toEqual(Array(24).fill(2.5));
  });

  it("a step tool named after an Object.prototype key is not a tool (neon-pkg-maker-r1-2)", () => {
    const plan = planRecipe(recipe([step(1, "Constructor", {}), step(2, null, { constructor: 3 })]));
    expect(plan.applied).toEqual([]);
    expect(plan.skipped).toEqual([
      { step: 1, reason: "no structured settings (its text is shown, never applied)" },
      { step: 2, reason: "constructor: not a clip setting" },
    ]);
  });
});
