import { describe, expect, it } from "vitest";
import { ClipTimelineSchema, clipLayout, type EditingTacticItem, type RecipeItem } from "@stash/schema";
import { FIXTURES as fixtures } from "@stash/schema/fixtures";
import { applyRecipeOps, planRecipe, RECIPE_MODULE_BUILT } from "../src/recipe";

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
