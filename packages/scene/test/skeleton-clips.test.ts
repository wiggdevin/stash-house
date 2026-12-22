// A model's own clips play on any skeleton the stage understands, not only on calibrated two-legged figures: a
// four-legged animal runs while it travels, a machine with two roots and a node that is not a joint swings, and every
// clip that cannot play is listed with its reason. Built-in walk, wave, reach and holds stay with figures.
import { describe, expect, it } from "vitest";
import { check as checkReport } from "../src/check.ts";
import { bake, EVAL_PROFILE, evaluate, fitScale, jointWorldPositions, profileOf, rigOf, skeletonOf, timelineOf } from "../src/evaluate.ts";
import { planExport } from "../src/export/index.ts";
import { hashJson } from "../src/hash.ts";
import { applyOps } from "../src/ops.ts";
import { usedDigests } from "../src/revision.ts";
import { inspectGlb } from "../src/glb/index.ts";
import { dist, qangle, qaxis, qrot, sub } from "../src/math.ts";
import type { AssetProfile, Quat, Snapshot, Vec3 } from "../src/types.ts";
import { build, refusal } from "./fixtures/build.ts";
import { castScene, clipFigure, clipScene, FIGURE_CLIPS } from "./fixtures/clip.ts";
import { load, makeAnimalGlb, makeMachineGlb, ANIMAL_JOINTS, RUN, RUN_S, RUN_SWING_DEG, stageOf, STAND, type SkClip } from "./fixtures/animal.ts";
import { editGlbJson, GlbBuilder, addBoxMesh, makeFigureGlb, makePropGlb, type Json } from "./fixtures/glb-writer.ts";
import { pose, proofScene } from "./fixtures/proof.ts";
import { FIGURE_MOTION_BASELINE } from "./fixtures/figure-motion-baseline.ts";
import { motionSums, sumsDiffer } from "./fixtures/motion-sums.ts";

const I: Quat = [0, 0, 0, 1];
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (a: Quat, b: Quat) => (qangle(a, b) * 180) / Math.PI;
const swing = (d: number): Quat => qaxis([1, 0, 0], rad(d));
const animal = load(makeAnimalGlb());
const machine = load(makeMachineGlb());
const reasonsOf = (p: AssetProfile) => Object.fromEntries((p.refusedClips ?? []).map((r) => [r.id, r.reason]));
const skel = (p: AssetProfile) => (p.rig.status === "detected" ? p.rig.skeleton : undefined);
const idx = (p: AssetProfile, name: string) => { const k = skel(p)!.joints.findIndex((j) => j.name === name); if (k < 0) throw new Error(name); return k; };
const at = (inp: Snapshot, sec: number) => timelineOf(inp).beats[0]!.startS + sec;
const member = (inp: Snapshot, id: string, sec: number) => evaluate(inp, at(inp, sec)).members[id]!;
const issues = (inp: Snapshot) => checkReport(inp).issues;

describe("intake: which clips a skeleton can play, and why the others cannot", () => {
  it("keeps the animal's skeleton and its running clip; it is still not a figure", () => {
    const p = animal.profile;
    expect(p.rig.status).toBe("detected");
    expect(p.rig.status === "detected" && p.rig.reasons.join(" ")).toMatch(/no hips found/);
    expect(skel(p)!.joints.map((j) => j.name)).toEqual(ANIMAL_JOINTS.map((j) => j.name));
    expect(skel(p)!.anchor).toBe(idx(p, "body")); // the first joint that branches below the root
    expect(p.clipIds).toEqual(["run"]);
    expect(p.refusedClips).toBeUndefined();
    const run = animal.motion.clips[0]!;
    expect(run).toMatchObject({ id: "run", fps: 24, loops: true });
    expect(run.durationS).toBeCloseTo(RUN_S, 6);
    expect(run.joints.map((j) => j.joint).sort()).toEqual(["back_l_top", "back_r_top", "body", "front_l_top", "front_r_top", "root"]);
    // Not humanoid: no figure rig, so the built-in moves stay out of reach.
    const { input } = stageOf({ a: { model: animal, clip: "run" } });
    expect(rigOf(input, "a")).toBeUndefined();
    expect(skeletonOf(input, "a")!.joints).toHaveLength(ANIMAL_JOINTS.length);
  });

  it("plays a clip on an odd hierarchy: two roots, and a node that is not a joint between two joints", () => {
    const p = machine.profile;
    expect(p.rig.status).toBe("detected");
    const s = skel(p)!;
    expect(s.joints.filter((j) => j.parent === null).map((j) => j.name)).toEqual(["base", "pole"]);
    expect(s.joints[idx(p, "upper")]!.parent).toBe(idx(p, "lower")); // across the Pivot
    expect(s.anchor).toBe(idx(p, "base")); // the larger tree never branches: its root
    expect(p.clipIds).toEqual(["swing"]);
    expect(machine.motion.clips[0]!.loops).toBe(false);
  });

  it("drops the skeleton when no clip can play, so such models stay exactly as before", () => {
    const still = load(makeAnimalGlb([STAND]));
    expect(still.profile.rig.status).toBe("detected");
    expect(skel(still.profile)).toBeUndefined();
    expect(still.profile.clipIds).toEqual([]);
    const plain = load(makeAnimalGlb([]));
    expect(skel(plain.profile)).toBeUndefined();
    expect(plain.profile.refusedClips).toBeUndefined();
    const { input } = stageOf({ a: { model: still, clip: "stand" } });
    expect(member(input, "a", 0.5).jointLocal).toBeUndefined();
  });

  // One refusal each. Every refused clip is named in refusedClips with a reason a person can read.
  const refused = (bytes: Uint8Array, opts?: Parameters<typeof inspectGlb>[1]) => {
    const r = inspectGlb(bytes, opts);
    if (!r.ok) throw new Error(r.errors.join("; "));
    return r.profile;
  };
  const clip = (name: string, channels: SkClip["channels"]): SkClip => ({ name, channels });

  it("refuses a clip that holds one pose for its whole length (skeleton, not a figure)", () => {
    const p = refused(makeAnimalGlb([RUN, STAND]));
    expect(p.clipIds).toEqual(["run"]);
    expect(reasonsOf(p)).toEqual({ stand: "it holds one pose for its whole length, so it never changes the pose" });
  });

  it("refuses a clip that only slides the skeleton sideways, since the stage takes that out", () => {
    const slide = clip("slide", [{ node: "root", path: "translation", times: [0, 1], values: [0, 0, 0, 0.3, 0, 0.5] }]);
    const lift = clip("lift", [{ node: "root", path: "translation", times: [0, 1], values: [0, 0, 0, 0.3, 0.1, 0.5] }]);
    const reach = clip("reach", [{ node: "front_l_paw", path: "translation", times: [0, 1], values: [0, -0.25, 0, 0, -0.2, 0.05] }]);
    const p = refused(makeAnimalGlb([slide, lift, reach]));
    // A slide with a rise plays (the height is kept); moving one paw is a move even though no turn changes.
    expect(p.clipIds).toEqual(["lift", "reach"]);
    expect(reasonsOf(p)).toEqual({ slide: "it holds one pose for its whole length, so it never changes the pose" });
  });

  it("refuses a clip with a single frame", () => {
    const p = refused(makeAnimalGlb([RUN, clip("pose", [{ node: "tail", path: "rotation", times: [0.3], values: [...swing(20)] }])]));
    expect(reasonsOf(p)).toEqual({ pose: "it has a single frame, so it never changes the pose" });
  });

  it("refuses a clip whose keys all fall at one instant", () => {
    const p = refused(makeAnimalGlb([RUN, clip("blink", [{ node: "tail", path: "rotation", times: [0, 1e-7], values: [...I, ...swing(20)] }])]));
    expect(reasonsOf(p)).toEqual({ blink: "all its keys fall at one instant, so it never changes the pose" });
  });

  it("refuses a clip that moves a node which is not a joint", () => {
    expect(reasonsOf(machine.profile)).toEqual({ tilt: 'it moves "Pivot", which is not a joint of the skeleton' });
  });

  it("refuses a clip that moves no joint", () => {
    // Every key holds the tail at its rest size: nothing moves.
    const p = refused(makeAnimalGlb([RUN, clip("hold", [{ node: "tail", path: "scale", times: [0, 1], values: [1, 1, 1, 1, 1, 1] }])]));
    expect(reasonsOf(p)).toEqual({ hold: "it moves no joint of the skeleton" });
  });

  it("refuses a clip that changes the shape of a mesh", () => {
    const p = refused(makeAnimalGlb([RUN, clip("puff", [
      { node: "tail", path: "rotation", times: [0, 1], values: [...I, ...swing(20)] },
      { node: "tail", path: "weights", times: [0, 1], values: [0, 1] },
    ])]));
    expect(reasonsOf(p)).toEqual({ puff: "it changes the shape of a mesh (morph weights), which the stage cannot play yet" });
  });

  it("refuses a clip over the sample budget, and still plays the ones that fit", () => {
    const p = refused(makeAnimalGlb([RUN, SWING_ANIMAL]), { maxClipSamples: 13 * 6 });
    expect(p.clipIds).toEqual(["run"]);
    expect(reasonsOf(p)).toEqual({ wag: "it is too long: the model's clips together are over the sample budget" });
  });

  it("refuses every clip of a model with no skeleton", () => {
    const p = refused(makeUnskinnedGlb());
    expect(p.rig.status).toBe("none");
    expect(p.clipIds).toEqual([]);
    expect(reasonsOf(p)).toEqual({ spin: "the model has no skeleton to play it on" });
  });

  it("refuses every clip when two joints share a name", () => {
    const p = refused(renameNode(makeAnimalGlb(), "tail", "neck"));
    expect(skel(p)).toBeUndefined();
    expect(reasonsOf(p)).toEqual({ run: "two joints of the skeleton share a name, so the clip cannot be matched to joints" });
  });

  it("refuses every clip when the skeleton cannot be posed", () => {
    const p = refused(editGlbJson(makeAnimalGlb(), (j) => { (j.nodes as Json[]).find((n) => n.name === "tail")!.scale = [1, 2, 1]; }));
    expect(skel(p)).toBeUndefined();
    expect(reasonsOf(p)).toEqual({ run: 'the skeleton cannot be posed: joint "tail" is stretched unevenly' });
  });

  it("still plays a clip that holds one pose on a calibrated figure, as before", () => {
    // Two identical keys a second apart: a figure plays it (holding the pose), unlike a skeleton that is not a figure.
    const hold = { name: "hold", channels: [{ joint: "head", path: "rotation" as const, times: [0, 1], values: [...I, ...I] }] };
    const fig = clipFigure([...FIGURE_CLIPS, hold]);
    expect(fig.profile.rig.status).toBe("ready");
    expect(fig.profile.clipIds).toContain("hold");
    expect(fig.profile.refusedClips).toEqual([{ id: "still", reason: "it has a single frame, so it never changes the pose" }]);
    expect(fig.motion.clips.find((c) => c.id === "hold")?.frames).toBe(25);
  });

  it("judges a loop by every root: a second root that drifts away does not loop, one that comes back does", () => {
    // A figure plus one extra joint moved out from under the hips to sit beside them as a second root. Its clip
    // closes on the figure's own joints; only the second root's travel decides whether the seam closes.
    const loops = (back: boolean) => {
      const drift = { joint: "x0", path: "translation" as const, times: [0, 0.5, 1], values: [0, 10, 0, 10, 10, 0, back ? 0 : 20, 10, 0] };
      const clip = { name: "drift", channels: [...FIGURE_CLIPS[1]!.channels, drift] };
      const raw = makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.7, 0.4], unitScale: 0.01, clips: [clip], extraJoints: 1 });
      const bytes = editGlbJson(raw, (j) => {
        const nodes = j.nodes as Json[];
        const x = nodes.findIndex((n) => /x0/.test(String(n.name)));
        for (const n of nodes) if (n.children) n.children = (n.children as number[]).filter((c) => c !== x);
        (nodes.find((n) => n.name === "Armature")!.children as number[]).push(x);
      });
      const r = inspectGlb(bytes);
      if (!r.ok) throw new Error(r.errors.join("; "));
      expect(r.profile.rig.status).toBe("ready");
      return r.motion.clips.find((c) => c.id === "drift")!.loops;
    };
    expect(loops(false)).toBe(false);
    expect(loops(true)).toBe(true);
  });
});

/** A 1 s clip of the tail alone, for the budget: 25 frames of one joint. */
const SWING_ANIMAL: SkClip = { name: "wag", channels: [{ node: "tail", path: "rotation", times: [0, 1], values: [...I, ...swing(20)] }] };

/** A box with no skin and one clip that turns it. */
function makeUnskinnedGlb(): Uint8Array {
  const g = new GlbBuilder();
  const mat = g.material({ pbrMetallicRoughness: { baseColorFactor: [0.5, 0.5, 0.5, 1] } });
  const mesh = addBoxMesh(g, [{ min: [-0.1, 0, -0.1], max: [0.1, 0.2, 0.1] }], mat, false);
  const node = g.node({ name: "Box", mesh }, true);
  const input = g.accessor(new Float32Array([0, 1]), "SCALAR", { min: [0], max: [1] });
  const output = g.accessor(new Float32Array([...I, ...qaxis([0, 1, 0], 1)]), "VEC4");
  g.json.animations = [{ name: "spin", samplers: [{ input, output, interpolation: "LINEAR" }], channels: [{ sampler: 0, target: { node, path: "rotation" } }] }];
  return g.build();
}
const renameNode = (bytes: Uint8Array, from: string, to: string) => editGlbJson(bytes, (j) => { (j.nodes as Json[]).find((n) => n.name === from)!.name = to; });

describe("playback on a skeleton", () => {
  const { input } = stageOf({ a: { model: animal, clip: "run", travel: [0.2, 0, 0.3], heightM: 0.05 } }, 2);
  // The snapshot's copy of the profile (on the 1e-9 grid) is the one the evaluator plays.
  const p = profileOf(input, "a")!, s = skel(p)!;
  const J = (name: string) => idx(p, name);
  const fit = fitScale(input, "a");
  const world = (sec: number) => jointWorldPositions(input, "a", member(input, "a", sec));

  it("moves the legs at the clip's own speed, looping, past the blend", () => {
    // Quarter cycle: front left and back right forward, the other pair back.
    for (const cycle of [1, 2, 3]) {
      const e = member(input, "a", 0.5 * cycle + 0.125);
      expect(deg(e.jointLocal![J("front_l_top")]!.rotation, swing(RUN_SWING_DEG))).toBeLessThan(1e-3);
      expect(deg(e.jointLocal![J("back_r_top")]!.rotation, swing(RUN_SWING_DEG))).toBeLessThan(1e-3);
      expect(deg(e.jointLocal![J("front_r_top")]!.rotation, swing(-RUN_SWING_DEG))).toBeLessThan(1e-3);
    }
    // Between samples, a quarter of the way to the swing.
    expect(deg(member(input, "a", 1.03125).jointLocal![J("front_l_top")]!.rotation, swing(RUN_SWING_DEG / 4))).toBeLessThan(1e-2);
  });

  it("holds every part the clip does not drive at its rest value", () => {
    for (const sec of [0, 0.4, 0.77, 1.3, 1.99]) {
      const e = member(input, "a", sec);
      for (const name of ["neck", "head", "tail", "front_l_knee", "front_l_paw", "back_r_paw"]) expect(e.jointLocal![J(name)]).toEqual(s.joints[J(name)]!.restLocal);
    }
  });

  it("takes out the clip's sideways travel at the anchor and keeps its height", () => {
    const rest = s.joints[J("body")]!.restLocal.positionM;
    for (const sec of [0.3, 0.5, 0.875, 1.25, 1.6]) {
      const e = member(input, "a", sec), body = world(sec)[J("body")]!;
      // The anchor sits where the member is, at its rest offset: the root's 0.5 forward per cycle (26 mm here) is
      // gone. 10 nm: the clip's samples are 32-bit numbers from the file.
      const off = sub(body, e.world.positionM);
      expect(off[0]).toBeCloseTo(0, 8);
      expect(off[2]).toBeCloseTo((rest[2] + p.modelToMember.positionM[2]) * fit, 8);
    }
    // The bob plays: up 3 cm (model) at each quarter, back down at each half.
    const y = (sec: number) => world(sec)[J("body")]![1] - member(input, "a", sec).world.positionM[1];
    expect(y(0.625) - y(0.5)).toBeCloseTo(0.03 * fit, 8);
    expect(y(1.125) - y(1)).toBeCloseTo(0.03 * fit, 8);
  });

  it("travels along its path while the legs move", () => {
    const a = member(input, "a", 0.375), b = member(input, "a", 1.625);
    expect(dist(a.world.positionM, b.world.positionM)).toBeGreaterThan(0.1);
    // Relative to the member, a paw is somewhere else from step to step: the legs are not frozen while it slides.
    const paw = (sec: number) => sub(world(sec)[J("front_l_paw")]!, member(input, "a", sec).world.positionM);
    expect(dist(paw(0.375), paw(0.625))).toBeGreaterThan(0.2 * fit);
    expect(dist(paw(0.375), paw(0.875))).toBeLessThan(1e-9); // one cycle later, the same step
  });

  it("faces and scales with the member", () => {
    const base = stageOf({ a: { model: animal, clip: "run" } }).input;
    const turned = stageOf({ a: { model: animal, clip: "run", yawDeg: 90, heightM: 0.1 } }).input;
    const rel = (inp: Snapshot, sec: number) => {
      const e = member(inp, "a", sec);
      return jointWorldPositions(inp, "a", e).map((x) => sub(x, e.world.positionM));
    };
    const q = qaxis([0, 1, 0], rad(90));
    for (const sec of [0.4, 0.7, 1.2]) {
      const a = rel(base, sec), b = rel(turned, sec);
      a.forEach((x, k) => { const want = qrot(q, x).map((c) => c * 2) as unknown as Vec3; expect(dist(b[k]!, want)).toBeLessThan(1e-9); });
    }
  });

  it("blends in from rest at the start and out to rest at the end", () => {
    const { input: inp } = stageOf({ a: { model: animal, clip: "run" } }, 2);
    const sc = structuredClone(inp.scene) as any;
    sc.beats["shot-run"].tracks.a.moves = [{ from: 0.25, to: 0.75, kind: "clip", clipId: "run" }];
    const mid = build({ scene: sc, shots: inp.shots, assets: inp.assets, motion: inp.motion });
    const top = (sec: number) => member(mid, "a", sec).jointLocal![J("front_l_top")]!.rotation;
    expect(deg(top(0.25), I)).toBeLessThan(1e-6);
    expect(deg(top(1.5), I)).toBeLessThan(1e-6); // rests after the move
    let worst = 0;
    for (let k = 0; k < 48; k++) worst = Math.max(worst, deg(top(0.5 + k / 240), top(0.5 + (k + 1) / 240)));
    expect(worst).toBeLessThan(2);
    // Without a clip move it simply rests.
    for (const sec of [0.1, 1.8]) expect(member(mid, "a", sec).jointLocal).toEqual(s.joints.map((j) => j.restLocal));
  });

  it("plays on the odd hierarchy: both sides of the node that is not a joint, and the second root", () => {
    const { input: inp } = stageOf({ m: { model: machine, clip: "swing" } }, 2);
    const mp = machine.profile, M = (n: string) => idx(mp, n);
    const e = member(inp, "m", 1); // half the shot, past the blend: the clip is at 1 s, its end
    expect(deg(e.jointLocal![M("lower")]!.rotation, swing(40))).toBeLessThan(1e-3);
    expect(deg(e.jointLocal![M("upper")]!.rotation, swing(-50))).toBeLessThan(1e-3);
    expect(deg(e.jointLocal![M("flag")]!.rotation, qaxis([0, 1, 0], rad(90)))).toBeLessThan(1e-3);
    expect(e.jointLocal![M("base")]).toEqual(skel(mp)!.joints[M("base")]!.restLocal);
    expect(e.jointLocal![M("pole")]).toEqual(skel(mp)!.joints[M("pole")]!.restLocal);
    const w0 = jointWorldPositions(inp, "m", member(inp, "m", 0)), w1 = jointWorldPositions(inp, "m", e);
    expect(dist(w0[M("claw")]!, w1[M("claw")]!)).toBeGreaterThan(0.1 * fitScale(inp, "m"));
  });

  it("gives the same pose on direct seek as after playing up to it, and bakes it", () => {
    const t = at(input, 1.37);
    const direct = evaluate(stageOf({ a: { model: animal, clip: "run", travel: [0.2, 0, 0.3] } }).input, t);
    const played = stageOf({ a: { model: animal, clip: "run", travel: [0.2, 0, 0.3] } }).input;
    for (const x of bake(played).times) if (x < t) evaluate(played, x);
    expect(evaluate(played, t)).toEqual(direct);
    const b = bake(input), k = 30;
    expect(b.members.a!.jointLocal![k]).toEqual(evaluate(input, b.times[k]!).members.a!.jointLocal);
  });
});

describe("what stays with figures", () => {
  const prop = load(makePropGlb([0.02, 0.02, 0.02], [0.8, 0.2, 0.2], false));

  it("refuses walk, wave and reach on the animal as before, and still plays its clip", () => {
    for (const move of [{ kind: "walk" }, { kind: "wave", hand: "right" }, { kind: "reach", hand: "right", targetId: "b" }] as const) {
      const { input } = stageOf({ a: { model: animal, clip: "run" }, b: { model: machine, at: [0.1, 0, 0] } });
      const sc = structuredClone(input.scene) as any;
      sc.beats["shot-run"].tracks.a.moves = [{ from: 0, to: 0.5, kind: "clip", clipId: "run" }, { from: 0.5, to: 1, ...move }];
      const inp = build({ scene: sc, shots: input.shots, assets: input.assets, motion: input.motion });
      const why = issues(inp).filter((i) => i.rule === "cannot-animate");
      expect(why).toHaveLength(1);
      expect(why[0]!.message).toMatch(new RegExp(`can't ${move.kind} in .*It has a skeleton, but no hips found`));
      expect(deg(member(inp, "a", 0.625).jointLocal![idx(animal.profile, "front_l_top")]!.rotation, swing(RUN_SWING_DEG))).toBeLessThan(1e-3);
    }
  });

  it("refuses to let the animal hold anything", () => {
    const { input } = stageOf({ a: { model: animal, clip: "run" }, p: { model: prop, at: [0.05, 0, 0] } });
    const sc = structuredClone(input.scene) as any;
    sc.members.p.role = "prop";
    sc.beats["shot-run"].holds = [{ from: 0, to: 1, objectId: "p", holderId: "a", hand: "right", offset: pose([0, 0, 0]) }];
    const inp = build({ scene: sc, shots: input.shots, assets: input.assets, motion: input.motion });
    expect(issues(inp).filter((i) => i.rule === "cannot-hold")).toHaveLength(1);
    expect(member(inp, "a", 0.5).hands).toBeUndefined();
  });
});

describe("checks and the profile contract", () => {
  it("says why a refused clip cannot play", () => {
    const { input } = stageOf({ m: { model: machine, clip: "tilt" } });
    const msg = issues(input).filter((i) => i.rule === "clip-unsupported").map((i) => i.message);
    expect(msg).toEqual([expect.stringMatching(/no usable animation called “tilt”.*stand still instead\. The clip can't play: it moves "Pivot", which is not a joint of the skeleton\.$/)]);
    const still = load(makeAnimalGlb([STAND]));
    expect(issues(stageOf({ a: { model: still, clip: "stand" } }).input).find((i) => i.rule === "clip-unsupported")!.message).toMatch(/The clip can't play: it holds one pose for its whole length/);
    expect(issues(stageOf({ a: { model: animal, clip: "run" } }).input).filter((i) => i.rule === "clip-unsupported" || i.rule === "cannot-animate")).toEqual([]);
  });

  it("reports nothing else for a running, travelling animal and a swinging machine", () => {
    const { input } = stageOf({
      a: { model: animal, clip: "run", travel: [0.03, 0, 0.05], heightM: 0.05 },
      m: { model: machine, clip: "swing", at: [-0.04, 0, 0], heightM: 0.06 },
    }, 2);
    expect(issues(input).map((i) => i.rule)).toEqual(["no-needs"]); // the stage fixture writes no requirements
  });

  it("judges the ground by the rest support points carried with the member, not by the clip's steps", () => {
    // The run's bob lifts every paw 3 cm (model) clear of the floor at each quarter; that is not measured.
    const { input } = stageOf({ a: { model: animal, clip: "run" } }, 2);
    const paw = idx(profileOf(input, "a")!, "front_l_paw");
    const pawY = (sec: number) => jointWorldPositions(input, "a", member(input, "a", sec))[paw]![1];
    expect(pawY(0.625) - pawY(0.5)).toBeGreaterThan(0.02 * fitScale(input, "a"));
    expect(issues(input).filter((i) => i.rule === "floating")).toEqual([]);
    // Raised 2 cm, the member itself floats, clip or not.
    const up = stageOf({ a: { model: animal, clip: "run", at: [0, 0.02, 0] } }, 2).input;
    expect(issues(up).filter((i) => i.rule === "floating").map((i) => i.message)).toEqual([expect.stringMatching(/^A floats 2\.0 cm above the card/)]);
  });

  const forge = (edit: (p: any) => void, model = animal) => {
    const { scene, shots, assets, motion } = stageOf({ a: { model, clip: "run" } });
    const forged = structuredClone(assets) as any;
    edit(forged[model.profile.digest]);
    return refusal({ scene, shots, assets: forged, motion }).join(" ");
  };

  it("refuses a forged skeleton when the snapshot is built", () => {
    const one = (edit: (p: any) => void, why: string) => expect(forge(edit)).toBe(`asset ${animal.profile.digest.slice(0, 12)}: ${why}`);
    one((p) => { p.rig.skeleton.anchor = 0; }, "rig.skeleton.anchor: the anchor is not the joint the skeleton's shape gives");
    one((p) => { p.rig.skeleton.joints[4].name = "neck"; }, "rig.skeleton.joints: two joints share a name");
    one((p) => { p.rig.skeleton.joints.pop(); }, "rig: the skeleton's joints do not match its joint count");
    one((p) => { p.clipIds = []; }, "rig.skeleton: a skeleton is kept only for a model with a clip to play");
    one((p) => { delete p.rig.skeleton; }, "clipIds: clips are listed for a model with no skeleton that can play them");
    one((p) => { p.refusedClips = [{ id: "run", reason: "no" }]; }, 'refusedClips: clip "run" is listed as playable and as refused');
  });

  it("treats a profile saved before skeleton clips as one that cannot play them", () => {
    const { scene, shots, assets, input, bytes } = stageOf({ a: { model: animal, clip: "run" } });
    const old = structuredClone(assets) as any;
    const prof = old[animal.profile.digest];
    delete prof.rig.skeleton;
    prof.clipIds = [];
    const before = build({ scene, shots, assets: old });
    expect(before.revision).not.toBe(input.revision);
    expect(member(before, "a", 0.6).jointLocal).toBeUndefined();
    expect(issues(before).filter((i) => i.rule === "clip-unsupported")).toHaveLength(1);
    // Its clip move cannot be exported, as before; and the file read again today is not the profile it was saved
    // with, so even standing still it is sent back to be checked again.
    const plan = planExport(before, bytes);
    expect(!plan.ok && plan.reason).toBe("missing-motion");
    const standing = structuredClone(scene) as any;
    delete standing.beats["shot-run"].tracks.a.moves;
    const stale = planExport(build({ scene: standing, shots, assets: old }), bytes);
    expect(!stale.ok && [stale.reason, stale.message]).toEqual(["asset-mismatch", expect.stringMatching(/check the model again before exporting/)]);
    expect(planExport(input, bytes).ok).toBe(true);
  });

  it("gives every saved stage a new revision, so an old revision never matches (the changed-profile rule)", () => {
    expect(EVAL_PROFILE).toBe("stash-stage-eval-8");
    // A figure stage saved under eval-7 with exactly today's inputs: its revision was the same fingerprint, under the
    // old profile name. It no longer matches, so an edit prepared against it is a conflict.
    const { input, scene, shots, assets, motion } = clipScene();
    const used = (r: Record<string, unknown>) => Object.fromEntries(usedDigests(scene).map((d) => [d, r[d] ?? null]));
    const payload = (profile: string) => ({ profile, scene, shots: shots.map((x) => ({ id: x.id, title: x.title, caption: x.caption, durationS: x.durationS, transition: x.transition })), assets: used(assets), motion: Object.fromEntries(usedDigests(scene).map((d) => [d, motion[d] ? hashJson(motion[d]) : null])) });
    expect(hashJson(payload(EVAL_PROFILE))).toBe(input.revision);
    const old = hashJson(payload("stash-stage-eval-7"));
    expect(old).not.toBe(input.revision);
    expect(applyOps(input, [], old)).toMatchObject({ ok: false, conflict: true });
  });
});

describe("calibrated figures are unchanged", () => {
  // Baked output of the existing figure fixtures against numbers taken before skeleton clips existed, within a relative
  // 1e-9: a change in the last bits of floating point passes, a changed pose does not.
  it("bakes the same motion as before", () => {
    expect(sumsDiffer(motionSums(bake(clipScene().input)), FIGURE_MOTION_BASELINE.clip)).toEqual([]);
    expect(sumsDiffer(motionSums(bake(castScene(2, 30, 3).input)), FIGURE_MOTION_BASELINE.cast)).toEqual([]);
    expect(sumsDiffer(motionSums(bake(proofScene().input)), FIGURE_MOTION_BASELINE.proof)).toEqual([]);
  });

  it("notices a changed pose, and lets float noise through", () => {
    const b = bake(clipScene().input);
    const fig = b.members.fig!;
    const noisy = { ...b, members: { ...b.members, fig: { ...fig, jointLocal: fig.jointLocal!.map((f) => f.map((p) => ({ ...p, positionM: [p.positionM[0] * (1 + 1e-13), p.positionM[1] * (1 + 1e-13), p.positionM[2] * (1 + 1e-13)] as Vec3 }))) } } };
    expect(sumsDiffer(motionSums(noisy), FIGURE_MOTION_BASELINE.clip)).toEqual([]);
    const moved = { ...b, members: { ...b.members, fig: { ...fig, jointLocal: fig.jointLocal!.map((f, k) => (k === 30 ? f.map((p, j) => (j === 5 ? { ...p, rotation: swing(0.01) } : p)) : f)) } } };
    expect(sumsDiffer(motionSums(moved), FIGURE_MOTION_BASELINE.clip).length).toBeGreaterThan(0);
  });

  it("notices two frames of one joint swapped, however far apart they are", () => {
    // Frames 0 and 101 sit a multiple of 101 numbers apart for any joint count, which a weight repeating every 101
    // values could not tell apart.
    const b = bake(clipScene().input);
    const fig = b.members.fig!;
    const at = (k: number) => fig.jointLocal![k]![16]!.rotation;
    expect(qangle(at(0), at(101)) * (180 / Math.PI)).toBeGreaterThan(10);
    const swapped = { ...b, members: { ...b.members, fig: { ...fig, jointLocal: fig.jointLocal!.map((f, k) => (k === 0 || k === 101 ? f.map((p, j) => (j === 16 ? { ...p, rotation: at(k === 0 ? 101 : 0) } : p)) : f)) } } };
    expect(sumsDiffer(motionSums(swapped), FIGURE_MOTION_BASELINE.clip).length).toBeGreaterThan(0);
  });

  it("notices one joint's turns about two axes swapped between frames", () => {
    // A turn of one radian about X at frame 58 and about Y at frame 62, then the two swapped: summed across components
    // in one weighted sum, the two moves cancel; summed per component they do not.
    const b = bake(clipScene().input);
    const fig = b.members.fig!;
    const head = skeletonOf(clipScene().input, "fig")!.joints.findIndex((j) => j.name.toLowerCase().endsWith("head"));
    expect(head).toBeGreaterThan(0);
    const turned = (x: Quat, y: Quat) => ({ ...b, members: { ...b.members, fig: { ...fig, jointLocal: fig.jointLocal!.map((f, k) => (k === 58 || k === 62 ? f.map((p, j) => (j === head ? { ...p, rotation: k === 58 ? x : y } : p)) : f)) } } });
    const qx = qaxis([1, 0, 0], 1), qy = qaxis([0, 1, 0], 1);
    expect(sumsDiffer(motionSums(turned(qy, qx)), motionSums(turned(qx, qy))).length).toBeGreaterThan(0);
  });
});
