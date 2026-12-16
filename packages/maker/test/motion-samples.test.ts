import { MOTION_LIMITS, planPreset, poseAt, presetSteps, type AnimStep } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { measure } from "./motion-samples";

describe.each(MOTION_LIMITS.fps)("motion at %i fps", (fps) => {
  it("eases the slide out without reversing or ending late", () => {
    const steps = presetSteps("slide-in-left");
    expect(steps).toEqual([
      { prop: "opacity", from: 0, to: 1, t: 0, dur: 0.5, ease: "easeOutExpo" },
      { prop: "x", from: -120, to: 0, t: 0, dur: 0.65, ease: "easeOut" },
    ]);
    const samples = measure(steps, fps);
    expect(samples.flatMap((m) => m.late)).toEqual([]);
    const x = samples.find((m) => m.prop === "x")!;
    // Export-grid peaks for easeOut, rounded up to the next hundredth.
    expect(x.peak).toBeLessThan(fps === 24 ? 12.66 : 10.02);
    expect(x.excludingStart).toBeLessThan(fps === 24 ? 1.53 : 0.94);
    expect(x.reversal).toBe(false);
    expect(poseAt(steps, 0).x).toBe(-120);
    expect(poseAt(steps, 0.65).x).toBe(0);
  });

  it("keeps the opacity cut at 0.4 s", () => {
    const steps = presetSteps("hold-then-cut");
    expect(steps.find((s) => s.prop === "opacity")).toEqual({ prop: "opacity", from: 0, to: 1, t: 0.4, dur: 0.05, ease: "linear" });
    const cut = measure(steps, fps).find((m) => m.prop === "opacity")!;
    expect(cut.travel.filter((d) => d !== 0)).toHaveLength(2);
    expect(cut.peak).toBeCloseTo(0.66);
  });

  it("travels at 300 px/s across a linear join", () => {
    const steps: AnimStep[] = [
      { prop: "x", from: 0, to: 150, t: 0, dur: 0.5, ease: "linear" },
      { prop: "x", from: 150, to: 300, t: 0.5, dur: 0.5, ease: "linear" },
    ];
    const [move] = measure(steps, fps);
    // Export rounds timestamps to milliseconds, so each interval can vary by up to 0.3 px.
    for (const d of move!.travel.slice(0, fps)) expect(Math.abs(d - 300 / fps)).toBeLessThan(0.301);
    expect(move!.travel[fps]).toBe(0);
  });
});

it("counts late stagger steps by layer on a five-second frame", () => {
  const result = planPreset("stagger-fade", Array.from({ length: 48 }, (_, i) => String(i)));
  if (!result.ok) throw new Error(result.error);
  const late = result.plan.map(({ steps }) => measure(steps, 30).flatMap((m) => m.late));
  expect(late.filter((steps) => steps.length)).toHaveLength(3);
  expect(late.flat()).toHaveLength(5);
  expect(Math.max(...late.flat().map((s) => s.t + s.dur))).toBe(5.25);
});
