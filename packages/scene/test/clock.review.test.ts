// The review's cases for the one clock, fixed: each fails on the code before ticks (c1fb406) and is checked here by
// the acceptance gate's own oracle (fixtures/clock.ts) as well as by what the review measured.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkMotion } from "../src/assets.ts";
import { evaluate, skeletonOf } from "../src/evaluate.ts";
import { expectedReadback, planExport, readbackQuery, verifyReadback, type ExportPlan } from "../src/export/index.ts";
import { inspectGlb } from "../src/glb/index.ts";
import { dist, qangle, qaxis } from "../src/math.ts";
import { TICK_RATE } from "../src/timeline.ts";
import type { Quat } from "../src/types.ts";
import { ANIMAL_BOXES, ANIMAL_JOINTS, makeSkeletonGlb, type SkClip } from "./fixtures/animal.ts";
import { checkShow, showWith, type Show } from "./fixtures/clock.ts";
import { variant } from "./fixtures/clean.ts";
import { pose } from "./fixtures/proof.ts";
import { lastCode, sampleAt } from "./fixtures/samples.ts";

const I: Quat = [0, 0, 0, 1];
const turn = (d: number): Quat => qaxis([0, 1, 0], (d * Math.PI) / 180);
const deg = (q: Quat) => (qangle(q, I) * 180) / Math.PI;
const planOf = (show: Show): ExportPlan => {
  const p = planExport(show.input, show.bytes);
  if (!p.ok) throw new Error(p.message);
  return p.plan;
};
const headOf = (show: Show) => skeletonOf(show.input, "sk")!.joints.findIndex((j) => j.name === "head");
const headAt = (show: Show, t: number) => deg(evaluate(show.input, t).members.sk!.jointLocal![headOf(show)]!.rotation);
/** A clip turning the head in STEP keys at these times to these angles, over `durationS`. */
const stepClip = (times: number[], angles: number[]): SkClip => ({ name: "act", channels: [{ node: "head", path: "rotation", interpolation: "STEP", times, values: angles.flatMap((d) => [...turn(d)]) }] });
const playing = { sk: { moves: [{ from: 0, to: 1, kind: "clip" as const, clipId: "act" }] } };

describe("one clock: the review's cases", () => {
  it("writes a STEP key at 0.500101 s of a 3 s shot where the evaluator applies it, so frame 12.5 shows 90 degrees", () => {
    const show = showWith([3], [playing], [0.500101], stepClip([0, 0.500101, 3], [0, 90, 90]));
    const plan = planOf(show);
    expect(headAt(show, 12.5 / 24)).toBeCloseTo(90, 6);
    // Its tick is round(0.500101 * 24,000) = 12,002: the package writes 0 degrees at 12,001 and 90 at 12,002.
    expect(plan.samples).toContainEqual({ tick: 12_001, code: 12.001 });
    expect(plan.samples).toContainEqual({ tick: 12_002, code: 12.002 });
    const h = headOf(show), at = (code: number) => deg(plan.baked.members.sk!.jointLocal![sampleAt(plan, code)]![h]!.rotation);
    expect([at(12), at(12.001), at(12.002), at(13)].map((x) => Math.round(x))).toEqual([0, 0, 90, 90]);
    expect(checkShow(show)).toEqual([]);
  });

  it("keeps the jump of a box hidden at the very end of a 0.833333 s shot", () => {
    const show = showWith([0.833333], [{ a: { visibility: [{ at: 1, shown: false }] } }], [0.833333]);
    const plan = planOf(show), cup = plan.baked.members.a!;
    expect(lastCode(plan)).toBe(20);
    expect(plan.samples.slice(-2)).toEqual([{ tick: 19_999, code: 19.999 }, { tick: 20_000, code: 20 }]);
    expect([cup.shown.at(-2), cup.shown.at(-1)]).toEqual([true, false]);
    expect(evaluate(show.input, 0.833333).members.a!.shown).toBe(false);
    expect(checkShow(show)).toEqual([]);
  });

  it("ends a 0.666667 s shot at frame 16, where the evaluator hides the box, not at frame 17", () => {
    const show = showWith([0.666667], [{ a: { visibility: [{ at: 1, shown: false }] } }], [0.666667]);
    const plan = planOf(show);
    expect(evaluate(show.input, 16 / 24).members.a!.shown).toBe(false);
    expect(lastCode(plan)).toBe(16);
    expect(plan.samples.slice(-2)).toEqual([{ tick: 15_999, code: 15.999 }, { tick: 16_000, code: 16 }]);
    expect(checkShow(show)).toEqual([]);
  });

  for (const end of [0.51005, 0.51012, 0.51025]) {
    it(`plays a 60 degree STEP pulse from 0.51 s to ${end} s as motion and writes both its edges`, () => {
      const show = showWith([1], [playing], [0.51, end], stepClip([0, 0.51, end, 1], [0, 60, 0, 0]));
      // Intake keeps it: the pulse is the clip's only motion.
      expect(Object.values(show.input.assets).find((p) => p.rig.status !== "none")!.clipIds).toEqual(["act"]);
      const a = Math.round(0.51 * TICK_RATE), z = Math.round(Math.fround(end) * TICK_RATE);
      expect(headAt(show, a / TICK_RATE)).toBeCloseTo(60, 4);
      expect(headAt(show, z / TICK_RATE)).toBeCloseTo(0, 4);
      const plan = planOf(show), ticks = plan.samples.map((x) => x.tick);
      for (const t of [a - 1, a, z - 1, z]) expect(ticks).toContain(t);
      expect(checkShow(show)).toEqual([]);
    });
  }
});

describe("one table of samples (cause 2)", () => {
  it("exports a box moving 80 mm over u .45 to .55 beside another box hidden at .5, its expected read-back exact", () => {
    const show = showWith([1], [{
      a: { poses: [{ at: 0.45, ...pose([0.03, 0, 0.03]) }, { at: 0.55, ...pose([0.11, 0, 0.03]) }] },
      b: { visibility: [{ at: 0.5, shown: false }] },
    }], [0.45, 0.5, 0.55]);
    const plan = planOf(show);
    expect(plan.samples).toContainEqual({ tick: 11_999, code: 11.999 });
    expect(plan.samples).toContainEqual({ tick: 12_000, code: 12 });
    const q = readbackQuery(plan);
    expect(verifyReadback(show.input, plan, q, expectedReadback(show.input, plan, q))).toEqual([]);
    expect(checkShow(show)).toEqual([]);
  });
});

describe("STEP keys are counted before they are read", () => {
  const manyKeys = (n: number) => {
    const times = Array.from({ length: n }, (_, k) => k / 400);
    return makeSkeletonGlb(ANIMAL_JOINTS, ANIMAL_BOXES, [stepClip(times, times.map((_, k) => (k % 2 ? 30 : 0)))], [0.7, 0.5, 0.3]);
  };
  it("takes in 8,000 and 32,000 STEP keys in time that grows with the keys, not their square", () => {
    const timed = (n: number) => { const bytes = manyKeys(n), t0 = performance.now(); const r = inspectGlb(bytes); return { ms: performance.now() - t0, r }; };
    timed(2_000);
    const small = timed(8_000), big = timed(32_000);
    expect(small.r.ok && small.r.profile.clipIds).toEqual(["act"]);
    expect(big.r.ok && big.r.profile.clipIds).toEqual(["act"]);
    // Quadratic, the 8,000 took 537 ms and 32,000 would take some 8 s.
    expect(big.ms).toBeLessThan(1_500);
    expect(big.ms).toBeLessThan(10 * small.ms + 300);
  }, 60_000);

  it("refuses stored motion whose STEP keys go over the sample limit", () => {
    const bytes = manyKeys(10);
    const m = inspectGlb(bytes);
    if (!m.ok) throw new Error(m.errors.join("; "));
    const motion = structuredClone(m.motion) as unknown as { clips: { joints: { steps?: { rotation?: { at: number[]; values: number[] } } }[] }[] };
    const st = motion.clips[0]!.joints.find((j) => j.steps?.rotation)!.steps!.rotation!;
    const n = 150_000;
    st.at = Array.from({ length: n }, (_, k) => (k / n) * 0.02);
    st.values = Array.from({ length: n }, () => [0, 0, 0, 1]).flat();
    const r = checkMotion(m.profile.digest, motion, m.profile);
    expect(r.ok ? "accepted" : r.errors.join(" | ")).toMatch(/the clips hold \d+ joint samples, over the 150000 limit/);
  });
});

describe("holds and keys on the one clock", () => {
  // A root key a millionth of the shot after a release is the release's own tick. Compared as raw times, it was
  // taken as a later key: the box left the hand and crossed 105 mm inside that one tick, a jump no sample holds.
  it("treats a root key in the tick of a release as part of that instant, so the box stays where it was let go", () => {
    const input = variant((scene) => {
      const s = scene as any; // the fixture's scene is read-only; this edit is the test's own copy
      delete s.beats["shot-a"].tracks.ava.moves;
      s.beats["shot-a"].holds = [{ from: 0, to: 0.5, objectId: "cake", holderId: "ava", hand: "right", offset: { positionM: [0, 0, 0], rotation: [0, 0, 0, 1] } }];
      s.beats["shot-a"].tracks.cake = { poses: [{ at: 0.500001, ...pose([0.05, 0, 0.05]) }] };
    });
    const tick = 1 / TICK_RATE, release = 1; // shot-a is 2 s long, so u = .5 is 1 s
    const at = (t: number) => evaluate(input, t).members.cake!.world.positionM;
    let step = 0;
    for (let k = -2; k < 2; k++) step = Math.max(step, dist(at(release + k * tick), at(release + (k + 1) * tick)));
    expect(step).toBeLessThan(1e-6);
  });
});

describe("one source of time", () => {
  it("has no second rule for instants left in the source", () => {
    const src = join(import.meta.dirname, "../src");
    const files = readdirSync(src, { recursive: true }).map(String).filter((f) => /\.(ts|py)$/.test(f));
    const found = files.flatMap((f) => (/\b(INSTANT_S|instantOf|sameInstant|frameOfInstant|HOLD_FRAMES|SAMPLE_FPS)\b/.test(readFileSync(join(src, f), "utf8")) ? [f] : []));
    expect(found).toEqual([]);
  });
});
