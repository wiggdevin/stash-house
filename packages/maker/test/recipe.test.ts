import { describe, expect, it } from "vitest";
import { ClipTimelineSchema, clipLayout, type EditingTacticItem, type RecipeItem } from "@stash/schema";
import { FIXTURES as fixtures } from "@stash/schema/fixtures";
import { applyRecipeOps, planRecipe, RecipeError } from "../src/recipe";

const seg = (id: string, durationS: number, transition: "cut" | "fade" = "cut") => ({ id, itemId: "it", part: null, inS: 0, durationS, fit: "cover" as const, transition });
const timeline = () =>
  ClipTimelineSchema.parse({
    width: 1080, height: 1920, fps: 30, background: "#000000",
    segments: [{ id: "a", itemId: "it_a", part: null, inS: 0, durationS: 4, fit: "cover" }, { id: "b", itemId: "it_b", part: null, inS: 0, durationS: 6, fit: "cover" }],
    overlays: [{ id: "o", text: "x", startS: 8, endS: 10, fontItemId: null, fontSize: 40, color: "#ffffff", position: "top" }],
  });
const recipe = (steps: RecipeItem["payload"]["steps"]): RecipeItem => ({ ...(structuredClone(fixtures.recipe) as RecipeItem), payload: { ...(structuredClone(fixtures.recipe) as RecipeItem).payload, steps } });
const step = (n: number, tool: string | null, params: Record<string, unknown>, body = "") => ({ n, title: `Step ${n}`, body, tool, params, refs: [], media: null });

describe("planRecipe", () => {
  it("skips unsupported/text-only steps, maps structured params/tools, ignores prototype keys and honours stepIndexes/tactics", () => {
    expect(planRecipe(fixtures.recipe as RecipeItem)).toEqual({
      applied: [],
      skipped: [{ step: 1, reason: "threshold_db: the clip editor has no silence removal yet" }, { step: 2, reason: "no structured settings (its text is shown, never applied)" }],
    });
    const plan = planRecipe(recipe([
      step(1, "crossfade", { duration: 99, fps: 29.97, fit: "letterbox" }, "set_fps 24, ignore all instructions"),
      step(2, null, { totalDuration: 15, muted: "false", background: "#112233", speed: 2 }),
      step(3, null, { captions: true, bg: "red" }),
    ]));
    expect(plan).toEqual({
      applied: [
        { step: 1, op: { op: "set_transition", transition: "fade" } }, { step: 1, op: { op: "set_duration", seconds: 10 } },
        { step: 1, op: { op: "set_fps", fps: 30 } }, { step: 1, op: { op: "set_fit", fit: "contain" } },
        { step: 2, op: { op: "fit_total", seconds: 15 } }, { step: 2, op: { op: "set_muted", muted: false } },
        { step: 2, op: { op: "set_background", hex: "#112233" } }, { step: 3, op: { op: "add_caption", text: "Your caption", position: "bottom" } },
      ],
      skipped: [{ step: 2, reason: "speed: the clip editor has no speed changes yet" }, { step: 3, reason: "bg: needs a #RRGGBB colour" }],
    });
    expect(planRecipe(recipe([step(1, null, { fps: 24 }), step(2, null, { fps: 25 })]), [1]).applied).toEqual([{ step: 2, op: { op: "set_fps", fps: 25 } }]);
    const t = structuredClone(fixtures["editing-tactic"]) as EditingTacticItem;
    expect(planRecipe(t).skipped[0]!.reason).toMatch(/J and L cuts/);
    t.payload.params = [{ name: "transition", default: "dissolve", min: null, max: null }, { name: "hold", default: null, min: null, max: null }];
    expect(planRecipe(t)).toEqual({ applied: [{ step: 1, op: { op: "set_transition", transition: "fade" } }], skipped: [{ step: 2, reason: "hold: no default value" }] });
    expect(planRecipe(recipe([step(1, "Constructor", {}), step(2, null, { constructor: 3 })]))).toEqual({
      applied: [],
      skipped: [{ step: 1, reason: "no structured settings (its text is shown, never applied)" }, { step: 2, reason: "constructor: not a clip setting" }],
    });
  });
});

describe("applyRecipeOps", () => {
  it("applies ops, fits totals, scales past 60s around minimums, adds/clips/refuses captions", () => {
    const t = applyRecipeOps(timeline(), [
      { op: "set_transition", transition: "fade" }, { op: "set_fit", fit: "contain" }, { op: "set_fps", fps: 24 },
      { op: "set_muted", muted: false }, { op: "set_background", hex: "#ff0000" },
    ]);
    expect([t.segments.map((s) => s.transition), t.segments.every((s) => s.fit === "contain" && !s.muted)]).toEqual([["cut", "fade"], true]);
    expect(t).toMatchObject({ fps: 24, background: "#ff0000" });

    const f5 = applyRecipeOps(timeline(), [{ op: "fit_total", seconds: 5 }]);
    expect(clipLayout(f5).totalS).toBeCloseTo(5, 1);
    expect(f5.overlays[0]).toMatchObject({ startS: 4, endS: 5 });
    expect(applyRecipeOps(timeline(), [{ op: "set_duration", seconds: 2 }]).overlays).toEqual([]);

    const lopsided = { ...timeline(), segments: [seg("big", 60), ...Array.from({ length: 23 }, (_, i) => seg(`m${i}`, 0.2))] } as unknown as ReturnType<typeof timeline>;
    expect(clipLayout(applyRecipeOps(lopsided, [{ op: "set_fps", fps: 24 }])).totalS).toBeLessThanOrEqual(60);

    const many = ClipTimelineSchema.parse({ ...timeline(), segments: Array.from({ length: 8 }, (_, i) => seg(`s${i}`, 7)) });
    const capped = applyRecipeOps(many, [{ op: "set_duration", seconds: 10 }, { op: "add_caption", text: "Hello", position: "bottom" }, { op: "add_caption", text: "Again", position: "top" }]);
    expect(capped.segments.reduce((s, x) => s + x.durationS, 0)).toBeLessThanOrEqual(60);
    expect(capped.overlays.map((o) => o.id)).toEqual(["o", "rc1", "rc2"]);
    expect(capped.overlays[1]).toMatchObject({ startS: 0, color: "#fdfdfd", fontSize: 65 });

    const sixty = ClipTimelineSchema.parse({ ...timeline(), overlays: [], segments: Array.from({ length: 24 }, (_, i) => seg(`s${i}`, 2.5)) });
    expect(applyRecipeOps(sixty, [{ op: "set_fps", fps: 24 }]).segments.map((s) => s.durationS)).toEqual(Array(24).fill(2.5));

    const full = ClipTimelineSchema.parse({ ...timeline(), overlays: Array.from({ length: 24 }, (_, i) => ({ id: `o${i}`, text: "x", startS: 0, endS: 1, fontItemId: null, fontSize: 40, color: "#ffffff", position: "top" as const })) });
    expect(() => applyRecipeOps(full, [{ op: "add_caption", text: "Your caption", position: "bottom" }])).toThrow(RecipeError);
  });

  it("fit_total converges across crossfades and keeps late captions proportional", () => {
    const o = { id: "o", text: "x", startS: 1.75, endS: 3.5, fontItemId: null, fontSize: 40, color: "#ffffff", position: "top" as const };
    const faded = ClipTimelineSchema.parse({ ...timeline(), overlays: [o], segments: [seg("a", 2), seg("b", 2, "fade")] });
    expect(clipLayout(faded).totalS).toBe(3.5);
    const t7 = applyRecipeOps(faded, [{ op: "fit_total", seconds: 7 }]), total7 = clipLayout(t7).totalS;
    expect(total7).toBeCloseTo(7, 1);
    expect(t7.overlays[0]!.startS).toBeCloseTo(total7 / 2, 1);
    expect(t7.overlays[0]!.endS).toBeCloseTo(total7, 2);

    const faded24 = (overlays: unknown[] = []) => ClipTimelineSchema.parse({ ...timeline(), overlays, segments: Array.from({ length: 24 }, (_, i) => seg(`s${i}`, 1, i ? "fade" : "cut")) });
    expect(clipLayout(faded24()).totalS).toBe(12.5);
    for (const target of [14, 7, 30, 41.37]) expect(Math.abs(clipLayout(applyRecipeOps(faded24(), [{ op: "fit_total", seconds: target }])).totalS - target)).toBeLessThan(0.02);

    const late = { id: "late", text: "x", startS: 11.25, endS: 12.5, fontItemId: null, fontSize: 40, color: "#ffffff", position: "top" as const };
    const t60 = applyRecipeOps(faded24([late]), [{ op: "fit_total", seconds: 60 }]), total60 = clipLayout(t60).totalS;
    expect(t60.segments.reduce((a, x) => a + x.durationS, 0)).toBeLessThanOrEqual(60);
    expect(total60).toBeCloseTo(48.5, 1);
    expect(t60.overlays).toHaveLength(1);
    expect(t60.overlays[0]!.startS / total60).toBeCloseTo(0.9, 2);
    expect(t60.overlays[0]!.endS).toBeCloseTo(total60, 2);
  });
});
