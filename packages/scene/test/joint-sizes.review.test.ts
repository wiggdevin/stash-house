// Joint sizes, review round 1: the cases a review found wrong, each without Blender (the proofs beside this file run
// them through Blender and OpenUSD). A pivot scaled 0.01 above the lamp's bulb; armatures in centimetres, turned, or
// scaled 100; cubic size curves that swing between the stage's frames or only drift within the noise; a parent sized
// to nothing at a shape frame; size clips that would crowd out a plain clip; the public rigid-pose paths; a tiny joint
// turned at rest; and a profile checked before sizes played.
import { describe, expect, it } from "vitest";
import { inspectGlb, posedBounds, scaleFloor } from "../src/glb/index.ts";
import { expectedReadback, MIN_JOINT_SCALE, planExport, readbackQuery, verifyReadback, type ExportPlan } from "../src/export/index.ts";
import { evaluate, EVAL_PROFILE, skeletonOf, timelineOf } from "../src/evaluate.ts";
import * as api from "../src/index.ts";
import { dist, minvert, mmul, mpoint, qaxis, type Mat4 } from "../src/math.ts";
import { jointMatrices } from "../src/rig.ts";
import type { Quat, Snapshot, Vec3 } from "../src/types.ts";
import { build } from "./fixtures/build.ts";
import { box, load, makeSkeletonGlb, stageOf, type SkClip, type SkJoint, type SkRest } from "./fixtures/animal.ts";
import { LAMP, LAMP_BOXES, makeLampGlb, SPREAD, SQUASH } from "./fixtures/lamp.ts";
import { makeFootBoxGlb, makeHighBoxGlb, makeStandingGlb } from "./fixtures/standing.ts";

const I: Quat = [0, 0, 0, 1];
const failure = (r: ReturnType<typeof planExport>) => (r.ok ? "" : r.message);
const okPlan = (r: ReturnType<typeof planExport>): ExportPlan => { if (!r.ok) throw new Error(r.message); return r.plan; };
const staged = (bytes: Uint8Array, clip: string, durationS = 2) => stageOf({ a: { model: load(bytes), clip, heightM: 0.2 } }, durationS);

/** Card to Blender axes, as the plan writes its matrices (a turn: distances are the same either side). */
const C: Mat4 = [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1];
const C_INV = minvert(C)!;
const fromRows = (r: readonly number[]): Mat4 => Array.from({ length: 16 }, (_, k) => r[(k % 4) * 4 + (k >> 2)]!) as Mat4;
/** Inverse of an affine matrix with tiny scales. */
const invAffine = (m: readonly number[]): Mat4 => {
  const l = [0, 4, 8].map((i) => Math.hypot(m[i]!, m[i + 1]!, m[i + 2]!));
  const inv = minvert(m.map((x, i) => (i < 12 ? x / l[i >> 2]! : x)))!;
  return inv.map((x, i) => (i % 4 < 3 ? x / l[i % 4]! : x)) as Mat4;
};
const corners = (b: { min: Vec3; max: Vec3 }): Vec3[] => [0, 1, 2, 3, 4, 5, 6, 7].map((k) => [k & 1 ? b.max[0] : b.min[0], k & 2 ? b.max[1] : b.min[1], k & 4 ? b.max[2] : b.min[2]]);

/**
 * Brute force, from the plan's own numbers: the furthest any corner of the lamp's boxes is drawn, at any frame, from
 * where the stage draws it, with every joint as the plan keeps it (its `kept` matrices) against the evaluator's true
 * matrices. Bind matrices are each joint's rest inverted (the fixtures' `exactBind`).
 */
function keptMove(input: Snapshot, plan: ExportPlan, boxes = LAMP_BOXES): number {
  const m = plan.data.members[0]!;
  if (m.kind !== "model" || !m.joints?.kept) throw new Error("the member was not planned with sizes");
  const rig = skeletonOf(input, m.id)!, b = plan.baked.members[m.id]!;
  const bind = jointMatrices(rig.joints).map(invAffine);
  const ix = new Map(rig.joints.map((j, k) => [j.name, k]));
  let most = 0;
  b.jointLocal!.forEach((locals, f) => {
    const truth = jointMatrices(rig.joints, locals);
    for (const bx of boxes) {
      const j = ix.get(bx.joint)!, kept = mmul(C_INV, mmul(fromRows(m.joints!.kept![f]![j]!), C));
      for (const v of corners(bx)) most = Math.max(most, dist(mpoint(mmul(kept, bind[j]!), v), mpoint(mmul(truth[j]!, bind[j]!), v)));
    }
  });
  return most;
}

describe("review 1: a scaled node between joints, and the floor", () => {
  // A pivot scaled 0.01 right above the bulb, its bind undoing that (100), so the bulb is drawn at full size.
  const PIVOTED: SkJoint[] = LAMP.map((j) => (j.name === "bulb" ? { ...j, via: { name: "pivot", pos: [0, 0.7, 0] } } : j));
  const pivoted: SkRest = { viaScale: { pivot: [0.01, 0.01, 0.01] }, exactBind: true };
  const BLINK: SkClip = { name: "blink", channels: [{ node: "bulb", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 0, 0, 0, 1, 1, 1] }] };

  it("1. keeps a bulb that vanishes under a pivot scaled 0.01 at the floor on its own size, not 5% of it", () => {
    const s = staged(makeLampGlb([BLINK], pivoted, PIVOTED), "blink");
    const plan = okPlan(planExport(s.input, s.bytes));
    // Brute force from the plan's kept matrices: the bulb is a speck where it vanishes (the floor on the bone Blender
    // keys, its own size), within what the floor may move; kept at the floor on its folded size it was 5% of its height.
    expect(keptMove(s.input, plan)).toBeLessThanOrEqual(4.5e-4); // a speck: under 0.9 of the 0.0005 reach this was written against
    const m = plan.data.members[0]!;
    if (m.kind !== "model" || !m.joints?.kept) throw new Error("not planned with sizes");
    // The bulb's own size at its smallest, out of the kept matrices: the stalk's inverse times the bulb, the pivot's 0.01 taken out.
    const own = Math.min(...m.joints.kept.map((f) => {
      const at = (j: number) => mmul(C_INV, mmul(fromRows(f[j]!), C));
      return Math.hypot(...mmul(invAffine(at(1)), at(2)).slice(0, 3)) / 0.01;
    }));
    expect(own).toBeCloseTo(MIN_JOINT_SCALE, 9);
  });

  it("1. sibling: a root joint under an armature scaled 0.01 that shrinks to 2% is kept where the stage has it", () => {
    const DWINDLE: SkClip = { name: "dwindle", channels: [{ node: "base", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 0.02, 0.02, 0.02, 1, 1, 1] }] };
    const s = staged(makeLampGlb([DWINDLE], { armature: { scale: 0.01 }, exactBind: true }), "dwindle");
    const plan = okPlan(planExport(s.input, s.bytes));
    expect(keptMove(s.input, plan)).toBeLessThanOrEqual(4.5e-4); // a speck: under 0.9 of the 0.0005 reach this was written against
  });

  it("1. a bulb under the pivot that only halves plays and is kept exactly", () => {
    const HALVE: SkClip = { name: "halve", channels: [{ node: "bulb", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 0.5, 0.5, 0.5, 1, 1, 1] }] };
    const s = staged(makeLampGlb([HALVE], pivoted, PIVOTED), "halve");
    const plan = okPlan(planExport(s.input, s.bytes));
    expect(keptMove(s.input, plan)).toBeLessThan(1e-6);
  });
});

describe("audit: a node between joints that Blender keeps at the floor for good", () => {
  it("A. expects a bulb under a pivot scaled 0.0001 (position-only bind) at the pivot's floor, as Blender keys it, not at 0.0001", () => {
    const PIVOTED: SkJoint[] = LAMP.map((j) => (j.name === "bulb" ? { ...j, via: { name: "pivot", pos: [0, 0.7, 0] } } : j));
    const s = staged(makeLampGlb([SQUASH], { viaScale: { pivot: [1e-4, 1e-4, 1e-4] } }, PIVOTED), "squash", 1);
    const plan = okPlan(planExport(s.input, s.bytes)), q = readbackQuery(plan), key = plan.keys.a!;
    const between = plan.sized?.[key]?.between ?? [];
    expect(between.map((b) => ({ grow: b.grow.map((x) => Math.round(x * 1e6) / 1e6), below: b.below }))).toEqual([{ grow: [5, 5, 5], below: [2] }]);
    // The bulb's whole move from its bone at frame 0 (the stalk at full size): the floor's 0.0005, not the file's 0.0001.
    const rb = expectedReadback(s.input, plan, q), fr = rb.members[key]!.frames, first = fr[Object.keys(fr)[0]!]!, bulbName = plan.data.members[0]!.kind === "model" ? plan.data.members[0]!.joints!.names[2]! : "";
    const lin = first.joints[bulbName]!.slice(7);
    expect(Math.hypot(lin[0]!, lin[3]!, lin[6]!)).toBeCloseTo(5e-4, 9);
  });
});

describe("audit: read-back judges each joint's own axes, not only their lengths", () => {
  // The bulb flattened to a needle along x (1 x 0.0006 x 0.0006), rolled 90 degrees about x at frame 6 only.
  const ROLL: SkClip = { name: "roll", channels: [
    { node: "bulb", path: "scale", times: [0, 1], values: [1, 6e-4, 6e-4, 1, 6e-4, 6e-4] },
    { node: "bulb", path: "rotation", times: [0, 5 / 24, 6 / 24, 7 / 24, 1], values: [...I, ...I, ...qaxis([1, 0, 0], Math.PI / 2), ...I, ...I] },
  ] };
  it("B. finds a 90 degree roll missing from a flattened joint at frames 5 to 7, which its whole move and axis lengths both hide", () => {
    const s = staged(makeLampGlb([ROLL]), "roll", 1);
    const plan = okPlan(planExport(s.input, s.bytes)), q = readbackQuery(plan), key = plan.keys.a!;
    const good = expectedReadback(s.input, plan, q);
    expect(verifyReadback(s.input, plan, q, good)).toEqual([]);
    // The package without the roll: frame 5's bulb (unrolled, otherwise the same) at frames 5 to 7.
    const bulb = plan.data.members[0]!.kind === "model" ? plan.data.members[0]!.joints!.names[2]! : "", bad = structuredClone(good), fr = bad.members[key]!.frames;
    for (const f of ["6", "7"]) fr[f]!.joints[bulb] = [...fr["5"]!.joints[bulb]!];
    expect(verifyReadback(s.input, plan, q, bad).join(" | ")).toMatch(/a joint of a is turned \d+(\.\d+)? degrees off its own axes/);
  });

  it("B. fails, rather than skips, a joint whose parent the package collapses to nothing", () => {
    const s = staged(makeLampGlb([SQUASH]), "squash", 1);
    const plan = okPlan(planExport(s.input, s.bytes)), q = readbackQuery(plan), key = plan.keys.a!;
    const bad = expectedReadback(s.input, plan, q), stalk = plan.data.members[0]!.kind === "model" ? plan.data.members[0]!.joints!.names[1]! : "";
    const j = bad.members[key]!.frames["6"]!.joints[stalk]!;
    for (let i = 7; i < 16; i++) j[i] = 0;
    expect(verifyReadback(s.input, plan, q, bad).join(" | ")).toMatch(/sits under a parent the package shrinks to nothing/);
  });
});

describe("review 1: cubic size curves are judged on their exact turning points", () => {
  const TURN: SkClip["channels"][number] = { node: "side", path: "rotation", times: [0, 1], values: [...I, ...qaxis([0, 0, 1], Math.PI / 4)] };
  const cubic = (times: number[], keys: { in: Vec3; v: Vec3; out: Vec3 }[]): SkClip["channels"][number] =>
    ({ node: "bulb", path: "scale", interpolation: "CUBICSPLINE", times, values: keys.flatMap((k) => [...k.in, ...k.v, ...k.out]) });
  const inspect = (clip: SkClip) => { const r = inspectGlb(makeLampGlb([clip])); if (!r.ok) throw new Error(r.errors.join("; ")); return r; };
  const reason = (clip: SkClip) => inspect(clip).profile.refusedClips?.find((x) => x.id === clip.name)?.reason ?? "";

  it("2a. refuses a dip below zero that falls between two frames (every sample would read 1)", () => {
    const dip: SkClip = { name: "dip", channels: [TURN, cubic([0.5, 0.53125], [{ in: [0, 0, 0], v: [1, 1, 1], out: [-160, 0, 0] }, { in: [160, 0, 0], v: [1, 1, 1], out: [0, 0, 0] }])] };
    expect(reason(dip)).toMatch(/negative size \(mirrors it\)/);
  });

  it("2a. refuses a swell that falls between two frames, which the stage would never show", () => {
    const swell: SkClip = { name: "swell", channels: [TURN, cubic([0.5, 0.53125], [{ in: [0, 0, 0], v: [1, 1, 1], out: [160, 0, 0] }, { in: [-160, 0, 0], v: [1, 1, 1], out: [0, 0, 0] }])] };
    expect(reason(swell)).toMatch(/between the stage's frames/);
  });

  it("2a. keeps a linear size key that falls between two frames and says the stage does not show it; a clip keyed off the grid that frames follow says nothing", () => {
    const lin = (name: string, times: number[], v: number[]): SkClip => ({ name, channels: [TURN, { node: "bulb", path: "scale", times, values: v.flatMap((x) => [x, x, x]) }] });
    // Frames fall at 12/24 = 0.5 and 13/24 = 0.5417: the spike to 3 at 0.52 is between them.
    const spike = inspect(lin("spike", [0, 0.51, 0.52, 0.53, 1], [1, 1, 3, 1, 1]));
    expect(spike.profile.clipIds).toContain("spike");
    expect(spike.report.notes.join(" | ")).toMatch(/clip "spike" changes the size of a joint faster than the stage's frames follow/);
    // A steady grow keyed at 30 frames a second: every key lies on the line the frames draw.
    const grow = inspect(lin("grow30", Array.from({ length: 31 }, (_, k) => k / 30), Array.from({ length: 31 }, (_, k) => 1 + k / 30)));
    expect(grow.profile.clipIds).toContain("grow30");
    expect(grow.report.notes.join(" | ")).not.toMatch(/faster than the stage's frames follow/);
    // A fast shrink that starts between frames (a corner, not a peak): kept, but the line the frames draw cuts the
    // corner by more than 5%, so a note says so.
    const corner = inspect(lin("corner", [0, 0.52, 0.6, 1], [1, 1, 0.2, 0.2]));
    expect(corner.profile.clipIds).toContain("corner");
    expect(corner.report.notes.join(" | ")).toMatch(/clip "corner" changes the size of a joint faster than the stage's frames follow/);
  });

  it("C. says so when a cubic size curve that only rises leaves the line the frames draw (8% at a quarter frame in), without a turning point", () => {
    const k = (v: number) => ({ in: [0, 0, 0] as Vec3, v: [v, v, v] as Vec3, out: [0, 0, 0] as Vec3 });
    const rise: SkClip = { name: "rise", channels: [TURN, cubic([0, 0.25, 7 / 24, 1], [k(1), k(1), k(8), k(8)])] };
    const r = inspect(rise);
    expect(r.profile.clipIds).toContain("rise");
    expect(r.report.notes.join(" | ")).toMatch(/clip "rise" changes the size of a joint faster than the stage's frames follow/);
    // The file's curve a quarter frame after frame 6 is 2.09375; the frames draw 2.75 there.
    const c = r.motion.clips.find((x) => x.id === "rise")!, bulb = c.joints.find((j) => j.scale)!;
    const at6 = bulb.scale![6 * 3]!, at7 = bulb.scale![7 * 3]!;
    expect(at6 + (at7 - at6) * 0.25).toBeCloseTo(2.75, 6);
  });

  it("2a. refuses a cubic size peak held at a key between two frames (zero tangents: no turning point inside a segment)", () => {
    const k = (v: number) => ({ in: [0, 0, 0] as Vec3, v: [v, v, v] as Vec3, out: [0, 0, 0] as Vec3 });
    const peak: SkClip = { name: "peak", channels: [TURN, cubic([0, 0.51, 0.52, 0.53, 1], [k(1), k(1), k(3), k(1), k(1)])] };
    expect(reason(peak)).toMatch(/between the stage's frames/);
  });

  it("2b. a size channel that only drifts within the noise does not lengthen the clip", () => {
    const LOOP: SkClip["channels"][number] = { node: "side", path: "rotation", times: [0, 0.5, 1], values: [...I, ...qaxis([0, 0, 1], Math.PI / 4), ...I] };
    const drift: SkClip = { name: "drift", channels: [LOOP, cubic([0, 2], [{ in: [0, 0, 0], v: [1, 1, 1], out: [0.00025, 0.00025, 0.00025] }, { in: [0.00025, 0.00025, 0.00025], v: [1, 1, 1], out: [0, 0, 0] }])] };
    const r = inspect(drift);
    const c = r.motion.clips.find((x) => x.id === "drift")!;
    expect(c.durationS).toBe(1);
    expect(c.joints.filter((j) => j.scale)).toEqual([]);
    // Played for 2 s, the arm is turning at 1.25 s (the clip loops), not standing still at its last key.
    const s = stageOf({ a: { model: load(makeLampGlb([drift])), clip: "drift", heightM: 0.2 } }, 2);
    const t0 = timelineOf(s.input).beats[0]!.startS, side = skeletonOf(s.input, "a")!.joints.findIndex((j) => j.name === "side");
    const turn = (sec: number) => evaluate(s.input, t0 + sec).members.a!.jointLocal![side]!.rotation;
    expect(Math.abs(turn(1.25)[2])).toBeGreaterThan(0.1);
  });

  it("plays smooth cubic sizes: an eased trough off the frame grid, and a grow from nothing", () => {
    const ease: SkClip = { name: "ease", channels: [TURN, cubic([0, 0.51, 1], [
      { in: [0, 0, 0], v: [1, 1, 1], out: [0, 0, 0] }, { in: [0, 0, 0], v: [0.5, 0.5, 0.5], out: [0, 0, 0] }, { in: [0, 0, 0], v: [1, 1, 1], out: [0, 0, 0] }])] };
    const grow: SkClip = { name: "cgrow", channels: [cubic([0, 1], [{ in: [0, 0, 0], v: [0, 0, 0], out: [0, 0, 0] }, { in: [0, 0, 0], v: [1, 1, 1], out: [0, 0, 0] }])] };
    const r = inspectGlb(makeLampGlb([ease, grow]));
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.profile.clipIds).toEqual(["ease", "cgrow"]);
  });
});

describe("review 1: read-back and the shapes it expects", () => {
  it("3. catches a frozen axis 44% small on a joint whose other axes are 600 times larger", () => {
    const PUFF: SkClip = { name: "puff", channels: [{ node: "bulb", path: "scale", times: [0, 0.5, 1], values: [1, 0.0005, 1, 1, 0.0015, 1, 1, 0.0005, 1] }] };
    const s = staged(makeLampGlb([PUFF]), "puff", 1);
    const plan = okPlan(planExport(s.input, s.bytes)), q = readbackQuery(plan);
    const good = expectedReadback(s.input, plan, q);
    expect(verifyReadback(s.input, plan, q, good)).toEqual([]);
    const bad = structuredClone(good), key = plan.keys.a!, bulb = plan.data.members[0]!.kind === "model" ? plan.data.members[0]!.joints!.names[2]! : "";
    const fr = bad.members[key]!.frames;
    for (let f = 5; f <= 19; f++) fr[String(f)]!.joints[bulb] = [...fr["4"]!.joints[bulb]!];
    expect(verifyReadback(s.input, plan, q, bad).join(" | ")).toMatch(/a joint of a is \d+(\.\d+)?% off its own size/);
  });

  it("5. works out the shape of a lamp whose stalk is sized to nothing at a shape frame, and of a lone box that vanishes", () => {
    const NAUGHT: SkClip = { name: "naught", channels: [{ node: "stalk", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 0, 0, 0, 1, 1, 1] }] };
    const s = staged(makeLampGlb([NAUGHT]), "naught", 1);
    const plan = okPlan(planExport(s.input, s.bytes)), q = readbackQuery(plan);
    expect(q.shapeFrames).toContain(12);
    expect(verifyReadback(s.input, plan, q, expectedReadback(s.input, plan, q))).toEqual([]);
    const SOLO: SkClip = { name: "solo", channels: [{ node: "solo", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 0, 0, 0, 1, 1, 1] }] };
    const one = makeSkeletonGlb([{ name: "solo", parent: null, pos: [0, 0, 0] }], [box("solo", [-0.05, -0.2, -0.05], [0.05, 0.2, 0.05])], [SOLO], [0.6, 0.6, 0.6]);
    const t = staged(one, "solo", 1);
    const p2 = okPlan(planExport(t.input, t.bytes)), q2 = readbackQuery(p2);
    expect(verifyReadback(t.input, p2, q2, expectedReadback(t.input, p2, q2))).toEqual([]);
    // The lone box at size zero (its joint at its middle, so the speck the floor leaves is within reach): a shape at its
    // joint, not a refusal.
    expect(posedBounds(one, [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]], MIN_JOINT_SCALE, {}, undefined, [[MIN_JOINT_SCALE, 0, 0, 0, 0, MIN_JOINT_SCALE, 0, 0, 0, 0, MIN_JOINT_SCALE, 0, 0, 0, 0, 1]])).not.toBeNull();
    // The same box standing on its joint (the joint at its foot): the floor's speck reaches the box's height times the
    // floor, within the allowance, so it exports and reads back.
    const foot = makeSkeletonGlb([{ name: "solo", parent: null, pos: [0, 0, 0] }], [box("solo", [-0.05, 0, -0.05], [0.05, 0.4, 0.05])], [SOLO], [0.6, 0.6, 0.6]);
    expect(posedBounds(foot, [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]], MIN_JOINT_SCALE, {}, undefined, [[MIN_JOINT_SCALE, 0, 0, 0, 0, MIN_JOINT_SCALE, 0, 0, 0, 0, MIN_JOINT_SCALE, 0, 0, 0, 0, 1]])).not.toBeNull();
    const u = staged(foot, "solo", 1), p3 = okPlan(planExport(u.input, u.bytes)), q3 = readbackQuery(p3);
    expect(verifyReadback(u.input, p3, q3, expectedReadback(u.input, p3, q3))).toEqual([]);
    // A box held high above the joint that sizes it: the speck the floor leaves lands well off the point the stage
    // draws, so the package is refused with a plain reason.
    const high = makeSkeletonGlb([{ name: "solo", parent: null, pos: [0, 0, 0] }], [box("solo", [-0.05, 1, -0.05], [0.05, 1.4, 0.05])], [SOLO], [0.6, 0.6, 0.6]);
    const h = staged(high, "solo", 1);
    expect(failure(planExport(h.input, h.bytes))).toMatchInlineSnapshot(`"a has a visible part on a joint scaled to almost nothing, and an AR file cannot carry that joint's motion. Apply the joint's scale in the model and check it again before exporting."`);
  });

  it("4. expects the same move from a lamp whose armature is in centimetres, or scaled 100, as from the plain lamp", () => {
    const lin = (rest: SkRest) => {
      const s = staged(makeLampGlb([SQUASH], rest), "squash", 1);
      const plan = okPlan(planExport(s.input, s.bytes)), q = readbackQuery(plan);
      const rb = expectedReadback(s.input, plan, q), key = plan.keys.a!;
      expect(verifyReadback(s.input, plan, q, rb)).toEqual([]);
      return Object.values(rb.members[key]!.frames).map((f) => Object.values(f.joints).map((j) => j.slice(7)));
    };
    const plain = lin({}), cm = lin({ armature: { scale: 0.01 }, exactBind: true }), big = lin({ armature: { scale: 100 }, exactBind: true });
    const off = (a: number[][][], b: number[][][]) => Math.max(...a.flatMap((f, i) => f.flatMap((j, k) => j.map((x, c) => Math.abs(x - b[i]![k]![c]!)))));
    expect(off(cm, plain)).toBeLessThan(1e-6);
    expect(off(big, plain)).toBeLessThan(1e-6);
  });
});

describe("audit: the floor charges only what it adds", () => {
  const exports = (bytes: Uint8Array, clip: string) => {
    const s = staged(bytes, clip, 1);
    const r = planExport(s.input, s.bytes);
    expect(failure(r)).toBe("");
    const plan = okPlan(r), q = readbackQuery(plan);
    expect(verifyReadback(s.input, plan, q, expectedReadback(s.input, plan, q))).toEqual([]);
  };

  it("D. exports a box on its foot that shrinks to just under the floor and back: only the sliver below the floor is charged", () => {
    const bytes = makeFootBoxGlb();
    expect(load(bytes).profile.clipIds).toContain("dip");
    exports(bytes, "dip");
    // Held high above its joint, the same dip is a 0.000001 sliver times 1.4 units; the whole floor would be 1.75 times
    // the allowance, so this one fails if the floor is charged in full, however wide the allowance is set.
    exports(makeHighBoxGlb(), "dip");
  });

  it("D. never charges less than the floor really moves a part: sizes at 0.9 of the floor, on the bone's own units, under a pivot, an armature in centimetres or scaled 100", () => {
    const PIVOTED: SkJoint[] = LAMP.map((j) => (j.name === "bulb" ? { ...j, via: { name: "pivot", pos: [0, 0.7, 0] } } : j));
    const NEAR = 0.9 * MIN_JOINT_SCALE;
    const dip = (node: string): SkClip => ({ name: "near", channels: [{ node, path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, NEAR, NEAR, NEAR, 1, 1, 1] }] });
    const cases: [string, Uint8Array][] = [
      ["bulb", makeLampGlb([dip("bulb")])],
      ["bulb under a pivot scaled 0.01", makeLampGlb([dip("bulb")], { viaScale: { pivot: [0.01, 0.01, 0.01] }, exactBind: true }, PIVOTED)],
      ["base under an armature scaled 0.01", makeLampGlb([dip("base")], { armature: { scale: 0.01 }, exactBind: true })],
      ["bulb under an armature scaled 100", makeLampGlb([dip("bulb")], { armature: { scale: 100 }, exactBind: true })],
      ["stalk", makeLampGlb([dip("stalk")])],
    ];
    for (const [what, bytes] of cases) {
      const s = staged(bytes, "near"), plan = okPlan(planExport(s.input, s.bytes));
      // The sizes the plan floors on, as planExport works them out (the most and least of each joint over the show).
      const frames = plan.baked.members["a"]!.jointLocal!, rig = skeletonOf(s.input, "a")!;
      const sizes = rig.joints.map((r, j) => {
        if (!frames.some((l) => l[j]!.size)) return null;
        const all = frames.flatMap((l) => l[j]!.size ?? [r.scale]);
        return { most: Math.max(r.scale, ...all), least: Math.min(r.scale, ...all) };
      });
      const reach = scaleFloor(bytes, MIN_JOINT_SCALE, rig.joints.map(() => 0), {}, sizes)!.reach, moved = keptMove(s.input, plan);
      expect(moved, what).toBeGreaterThan(0);
      // Equal for a box on its joint (the bound is exact there), up to the 1e-9 grid of the kept matrices.
      expect(reach, what).toBeGreaterThanOrEqual(moved * (1 - 1e-6));
    }
  });

  it("D. a whole figure that pops in from nothing, its root at its feet, plays and exports", () => {
    const bytes = makeStandingGlb();
    expect(load(bytes).profile.nativeHeight).toBeCloseTo(1.75, 5);
    expect(load(bytes).profile.clipIds).toContain("pop");
    const s = staged(bytes, "pop", 1), plan = okPlan(planExport(s.input, s.bytes));
    expect(Math.min(...plan.baked.members["a"]!.jointLocal!.map((l) => Math.min(...(l[0]!.size ?? [1]))))).toBe(0);
    exports(bytes, "pop");
  });
});

describe("review 1: what is kept, in what order, and through which public paths", () => {
  it("6. admits a plain clip before size clips that would use up the sample budget, keeping the file's order", () => {
    const N = 100;
    const chain: SkJoint[] = Array.from({ length: N }, (_, k) => ({ name: `j${k}`, parent: k ? `j${k - 1}` : null, pos: [0, k * 0.01, 0] as Vec3 }));
    const boxes = chain.map((j) => box(j.name, [-0.02, j.pos[1], -0.02], [0.02, j.pos[1] + 0.01, 0.02]));
    const size = (n: number): SkClip => ({ name: `size${n}`, channels: chain.map((j) => ({ node: j.name, path: "scale" as const, times: [0, 7.5, 15], values: [1, 1, 1, 1 + 0.05 * n, 1, 1, 1, 1, 1] })) });
    const turn: SkClip = { name: "turn", channels: chain.map((j) => ({ node: j.name, path: "rotation" as const, times: [0, 1.5, 3], values: [...I, ...qaxis([0, 0, 1], 0.05), ...I] })) };
    const r = inspectGlb(makeSkeletonGlb(chain, boxes, [size(1), size(2), size(3), size(4), turn], [0.5, 0.5, 0.5]));
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.profile.clipIds).toContain("turn");
    // Kept in the file's order; the size clip that no longer fits is the one left out.
    expect(r.profile.clipIds).toEqual(["size1", "size2", "size3", "turn"]);
    expect(r.profile.refusedClips?.find((x) => x.id === "size4")?.reason).toMatch(/too long/);
    expect(r.report.clips.map((c) => c.id)).toEqual(["size1", "size2", "size3", "size4", "turn"]);
  });

  it("7. exports jointMatrices, and the rigid-only paths refuse a sized pose", () => {
    const s = staged(makeLampGlb([SQUASH]), "squash", 1);
    const rig = skeletonOf(s.input, "a")!, t0 = timelineOf(s.input).beats[0]!.startS;
    const locals = evaluate(s.input, t0 + 0.5).members.a!.jointLocal!;
    const bulb = rig.joints.findIndex((j) => j.name === "bulb");
    const fn = (api as Record<string, unknown>).jointMatrices as typeof jointMatrices | undefined;
    expect(typeof fn).toBe("function");
    expect(fn!(rig.joints, locals)[bulb]![13]).toBeCloseTo(0.45, 6);
    expect(() => api.globals(rig.joints, locals)).toThrow(/size/);
    expect(() => api.jointGlobals(rig, locals)).toThrow(/size/);
  });

  it("8. keeps the axes of a tiny joint turned at rest in the plan's rest matrices", () => {
    const tilt = qaxis([0, 0, 1], Math.PI / 6);
    const s = staged(makeLampGlb([SPREAD], { rest: { bulb: { rotation: tilt, scale: [1e-9, 1e-9, 1e-9] } } }), "spread", 1);
    const plan = okPlan(planExport(s.input, s.bytes)), m = plan.data.members[0]!;
    if (m.kind !== "model" || !m.joints?.rest) throw new Error("no rest matrices");
    const rest = mmul(C_INV, mmul(fromRows(m.joints.rest[2]!), C));
    const x: Vec3 = [rest[0]!, rest[1]!, rest[2]!], l = Math.hypot(...x);
    expect(l).toBeCloseTo(1e-9, 15);
    expect(x[0] / l).toBeCloseTo(Math.cos(Math.PI / 6), 6);
    expect(x[1] / l).toBeCloseTo(Math.sin(Math.PI / 6), 6);
  });

  it("9. a profile checked before sizes played is visibly old: a new revision, and its export asks to check the model again", () => {
    expect(EVAL_PROFILE).toBe("stash-stage-eval-7");
    const s = staged(makeLampGlb([SQUASH]), "squash", 1);
    const digest = Object.keys(s.assets)[0]!, prof = s.assets[digest]!;
    // As intake wrote it before: the size clip refused, no clips to play.
    const { skeleton: _played, ...rig } = prof.rig as typeof prof.rig & { skeleton?: unknown };
    const old = { ...prof, rig, clipIds: [], refusedClips: [{ id: "squash", reason: "it changes the size of a joint, which the stage cannot play yet" }] };
    const member = s.scene.members.a!;
    const scene = { ...s.scene, beats: { "shot-run": { ...s.scene.beats["shot-run"]!, tracks: { a: {} } } }, members: { a: member } };
    const input = build({ scene, shots: s.shots, assets: { [digest]: old }, motion: {} });
    const r = planExport(input, s.bytes);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("asset-mismatch");
      expect(r.message).toMatch(/check the model again/);
    }
  });
});
