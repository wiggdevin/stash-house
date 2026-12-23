// One clock: beats from the ordered shot snapshot, half-open intervals except the last, 24 fps with a final sample.
import { describe, expect, it } from "vitest";
import { sampleRun } from "../src/interp.ts";
import { Q0 } from "../src/math.ts";
import { buildTimeline, locate, sampleTimes } from "../src/timeline.ts";
import type { ShotInput } from "../src/types.ts";
import { cleanScene } from "./fixtures/clean.ts";

const { scene } = cleanScene();
const shot = (id: string, durationS: number): ShotInput => ({ id, title: "", caption: "", durationS, transition: "cut" });

describe("timeline", () => {
  it("lays beats end to end in shot order and names untitled shots", () => {
    const r = buildTimeline(scene, [shot("shot-b", 1.5), shot("shot-a", 2)]);
    if (!r.ok) throw new Error(r.errors.join());
    expect(r.timeline.beats.map((b) => [b.shotId, b.startS, b.endS, b.title])).toEqual([["shot-b", 0, 1.5, "Shot 1"], ["shot-a", 1.5, 3.5, "Shot 2"]]);
    expect(r.timeline.totalS).toBe(3.5);
  });

  it("uses half-open intervals: a boundary belongs to the next beat, the very end to the last", () => {
    const r = buildTimeline(scene, [shot("shot-a", 2), shot("shot-b", 1.5)]);
    if (!r.ok) throw new Error();
    const tl = r.timeline;
    expect(locate(tl, 0)).toEqual({ index: 0, u: 0, tick: 0 });
    expect(locate(tl, 1.9998)).toMatchObject({ index: 0 });
    // Every time is read as its nearest tick (1/24,000 s): 1.2 ticks before the boundary is before it, under half a
    // tick before is the boundary itself.
    expect(locate(tl, 1.99995)).toMatchObject({ index: 0, tick: 47999 });
    expect(locate(tl, 1.99999)).toEqual({ index: 1, u: 0, tick: 48000 });
    expect(locate(tl, 2)).toEqual({ index: 1, u: 0, tick: 48000 });
    expect(locate(tl, 3.5)).toEqual({ index: 1, u: 1, tick: 84000 });
    expect(locate(tl, 99)).toEqual({ index: 1, u: 1, tick: 84000 });
    expect(locate(tl, -1)).toEqual({ index: 0, u: 0, tick: 0 });
    // start + u * duration in floating point still lands on the authored instant.
    expect(locate(tl, 2 + 0.3 * 1.5).u).toBe(0.3);
  });

  it("samples at 24 fps with an explicit final sample when the length is not whole frames", () => {
    const t = sampleTimes(6.1);
    expect(t.length).toBe(Math.ceil(6.1 * 24) + 1);
    expect(t[1]).toBeCloseTo(1 / 24, 12);
    expect(t.at(-1)).toBe(6.1);
    expect(t.at(-1)! - t.at(-2)!).toBeGreaterThan(0);
    const whole = sampleTimes(2);
    expect(whole.length).toBe(49);
    expect(whole.at(-1)).toBe(2);
  });

  it("refuses more than 24 shots, more than 60 s, duplicate ids and empty snapshots with plain errors", () => {
    const many = Array.from({ length: 25 }, (_, i) => shot(`s${i}`, 1));
    const r1 = buildTimeline(scene, many);
    expect(r1.ok).toBe(false);
    expect(!r1.ok && r1.errors.join()).toMatch(/24/);
    const long = buildTimeline(scene, [shot("a", 40), shot("b", 21)]);
    expect(!long.ok && long.errors.join()).toMatch(/60/);
    const dup = buildTimeline(scene, [shot("a", 1), shot("a", 1)]);
    expect(dup.ok).toBe(false);
    expect(buildTimeline(scene, []).ok).toBe(false);
  });

  it("keeps beats of deleted shots as orphans and reports fades as cuts", () => {
    const r = buildTimeline(scene, [{ ...shot("shot-b", 1), transition: "fade" }]);
    if (!r.ok) throw new Error();
    expect(r.timeline.orphans).toEqual(["shot-a"]);
    expect(r.timeline.fades).toEqual(["shot-b"]);
  });
});

describe("interpolation", () => {
  const p = (x: number) => ({ positionM: [x, 0, 0] as const, rotation: Q0 });
  const run = [{ at: 0, pose: p(0) }, { at: 0.3, pose: p(1) }, { at: 0.6, pose: p(1.05) }, { at: 1, pose: p(3) }];

  it("hits every key exactly and holds before the first and after the last", () => {
    for (const k of run) expect(sampleRun(run, k.at).positionM[0]).toBeCloseTo(k.pose.positionM[0], 12);
    expect(sampleRun([{ at: 0.5, pose: p(2) }], 0.1).positionM[0]).toBe(2);
    expect(sampleRun(run.slice(1), 0).positionM[0]).toBe(1);
    expect(sampleRun(run, 1).positionM[0]).toBe(3);
  });

  it("never overshoots (monotone) and starts and ends at rest", () => {
    let prev = -Infinity;
    for (let i = 0; i <= 1000; i++) {
      const x = sampleRun(run, i / 1000).positionM[0];
      expect(x).toBeGreaterThanOrEqual(prev - 1e-12);
      expect(x).toBeLessThanOrEqual(3 + 1e-12);
      prev = x;
    }
    const v0 = (sampleRun(run, 1e-6).positionM[0] - sampleRun(run, 0).positionM[0]) / 1e-6;
    const v1 = (sampleRun(run, 1).positionM[0] - sampleRun(run, 1 - 1e-6).positionM[0]) / 1e-6;
    expect(Math.abs(v0)).toBeLessThan(1e-3);
    expect(Math.abs(v1)).toBeLessThan(1e-3);
  });

  it("slerps rotation at constant angular speed", () => {
    const q = (a: number) => [0, Math.sin(a / 2), 0, Math.cos(a / 2)] as const;
    const r = [{ at: 0, pose: { positionM: [0, 0, 0] as const, rotation: q(0) } }, { at: 1, pose: { positionM: [0, 0, 0] as const, rotation: q(Math.PI / 2) } }];
    const mid = sampleRun(r, 0.5).rotation;
    expect(2 * Math.atan2(mid[1], mid[3])).toBeCloseTo(Math.PI / 4, 9);
  });
});
