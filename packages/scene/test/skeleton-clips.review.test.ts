// Regressions from the review of skeleton clips: joint order, loops and blends judged on the pose the stage shows, the
// anchor on the part that is drawn, joint scale, empty names, stored profiles and samples, the read-back's frames, and
// a measure of foot sliding.
import { describe, expect, it } from "vitest";
import { evaluate, footSlideM, jointWorldPositions, profileOf, timelineOf } from "../src/evaluate.ts";
import { expectedReadback, planExport, readbackQuery, verifyReadback } from "../src/export/index.ts";
import { inspectGlb } from "../src/glb/index.ts";
import { qaxis, sub } from "../src/math.ts";
import { checkProfile } from "../src/assets.ts";
import type { AssetProfile, Quat, Snapshot, Vec3 } from "../src/types.ts";
import { build, refusal } from "./fixtures/build.ts";
import { ANIMAL_BOXES, ANIMAL_JOINTS, box, load, makeAnimalGlb, makeMachineGlb, makeSkeletonGlb, stageOf, SWING, type SkClip, type SkJoint } from "./fixtures/animal.ts";
import { castScene, clipFigure } from "./fixtures/clip.ts";
import { editGlbJson, invTranslateScale, withInverseBind, type Json } from "./fixtures/glb-writer.ts";

const I: Quat = [0, 0, 0, 1];
const rad = (d: number) => (d * Math.PI) / 180;
const swing = (d: number): Quat => qaxis([1, 0, 0], rad(d));
const at = (inp: Snapshot, sec: number) => timelineOf(inp).beats[0]!.startS + sec;
const member = (inp: Snapshot, id: string, sec: number) => evaluate(inp, at(inp, sec)).members[id]!;
const skel = (p: AssetProfile) => (p.rig.status === "detected" ? p.rig.skeleton : undefined);
const idx = (p: AssetProfile, name: string) => { const k = skel(p)!.joints.findIndex((j) => j.name === name); if (k < 0) throw new Error(name); return k; };
const reasonsOf = (p: AssetProfile) => Object.fromEntries((p.refusedClips ?? []).map((r) => [r.id, r.reason]));
const inspect = (bytes: Uint8Array) => { const r = inspectGlb(bytes); if (!r.ok) throw new Error(r.errors.join("; ")); return r; };
/** The joints a clip changes the size of, as intake sampled it. */
const sizedIn = (r: ReturnType<typeof inspect>, clip: string) => r.motion.clips.find((c) => c.id === clip)!.joints.filter((j) => j.scale).map((j) => j.joint);

describe("review: intake", () => {
  it("1. reads a skin whose joints are listed child first, with both joints keyed in place", () => {
    const joints: SkJoint[] = [{ name: "tip", parent: "base", pos: [0, 0.6, 0] }, { name: "base", parent: null, pos: [0, 0.1, 0] }];
    const slide: SkClip = { name: "lift", channels: [
      { node: "tip", path: "translation", times: [0, 1], values: [0, 0.5, 0, 0, 0.5, 0] },
      { node: "base", path: "translation", times: [0, 1], values: [0, 0.1, 0, 0, 0.1, 0] },
    ] };
    const bob: SkClip = { name: "bob", channels: [{ node: "tip", path: "translation", times: [0, 1], values: [0, 0.5, 0, 0, 0.6, 0] }, { node: "base", path: "translation", times: [0, 1], values: [0, 0.1, 0, 0, 0.1, 0] }] };
    const bytes = makeSkeletonGlb(joints, [box("base", [-0.1, 0, -0.1], [0.1, 0.3, 0.1]), box("tip", [-0.05, 0.3, -0.05], [0.05, 0.7, 0.05])], [slide, bob], [0.4, 0.4, 0.4]);
    const p = inspect(bytes).profile;
    expect(skel(p)!.joints.map((j) => j.name)).toEqual(["tip", "base"]);
    expect(p.clipIds).toEqual(["bob"]);
    expect(reasonsOf(p)).toEqual({ lift: "it holds one pose for its whole length, so it never changes the pose" });
  });

  it("2. does not call a clip looping when a second root ends somewhere else", () => {
    const rise: SkClip = { name: "rise", channels: [
      { node: "lower", path: "rotation", times: [0, 0.5, 1], values: [...I, ...swing(20), ...I] },
      { node: "pole", path: "translation", times: [0, 1], values: [0.4, 0, 0, 0.4, 1, 0] },
    ] };
    const m = load(makeMachineGlb([rise]));
    expect(m.profile.clipIds).toEqual(["rise"]);
    expect(m.motion.clips[0]!.loops).toBe(false);
    // The machine's own swing still does not loop, and a clip that comes back does.
    const back: SkClip = { name: "back", channels: [{ node: "lower", path: "rotation", times: [0, 0.5, 1], values: [...I, ...swing(20), ...I] }] };
    expect(load(makeMachineGlb([SWING, back])).motion.clips.map((c) => [c.id, c.loops])).toEqual([["swing", false], ["back", true]]);
  });

  it("5. anchors on the drawn body, not on a control root with an undrawn helper", () => {
    const joints: SkJoint[] = [{ name: "ctrl", parent: null, pos: [0, 0, 0] }, { name: "helper", parent: "ctrl", pos: [0, 0, -0.8] },
      ...ANIMAL_JOINTS.filter((j) => j.name !== "root").map((j) => (j.parent === "root" ? { ...j, parent: "ctrl" } : j))];
    const shift: SkClip = { name: "shift", channels: [
      { node: "body", path: "translation", times: [0, 0.5, 1], values: [0, 0.6, 0, 0.5, 0.6, 0, 0, 0.6, 0] },
      { node: "front_l_top", path: "rotation", times: [0, 0.5, 1], values: [...I, ...swing(30), ...I] },
    ] };
    const model = load(makeSkeletonGlb(joints, ANIMAL_BOXES, [shift], [0.6, 0.5, 0.4]));
    const p = model.profile;
    expect(skel(p)!.anchor).toBe(idx(p, "body"));
    const { input } = stageOf({ a: { model, clip: "shift" } }, 2);
    const body = idx(p, "body");
    for (const sec of [0.3, 0.5, 0.7, 1.2]) {
      const e = member(input, "a", sec);
      expect(jointWorldPositions(input, "a", e)[body]![0] - e.world.positionM[0]).toBeCloseTo(0, 9);
    }
  });

  it("6. plays a clip that changes a joint's size on a skeleton with its sizes, and one that keeps it without", () => {
    const grow: SkClip = { name: "grow", channels: [
      { node: "tail", path: "rotation", times: [0, 1], values: [...I, ...swing(20)] },
      { node: "tail", path: "scale", times: [0, 1], values: [1, 1, 1, 1.5, 1.5, 1.5] },
    ] };
    const keep: SkClip = { name: "keep", channels: [
      { node: "tail", path: "rotation", times: [0, 1], values: [...I, ...swing(20)] },
      { node: "tail", path: "scale", times: [0, 1], values: [1, 1, 1, 1, 1, 1] },
    ] };
    const r = inspect(makeAnimalGlb([grow, keep]));
    expect(r.profile.clipIds).toEqual(["grow", "keep"]);
    expect(sizedIn(r, "grow")).toEqual(["tail"]);
    expect(sizedIn(r, "keep")).toEqual([]);
  });

  it("6. plays a clip whose scale keys hold a joint's rest size up to an exporter's float noise", () => {
    // The tail rests at 0.37; keys at 0.37 (1 +- 2e-5): float noise exporters write on every bone, far below anything visible.
    const s = 0.37, up = s * (1 + 2e-5), down = s * (1 - 2e-5);
    const noisy: SkClip = { name: "noisy", channels: [
      { node: "tail", path: "rotation", times: [0, 0.5, 1], values: [...I, ...swing(20), ...I] },
      { node: "tail", path: "scale", times: [0, 0.5, 1], values: [up, down, up, down, up, down, s, s, s] },
    ] };
    const grown: SkClip = { name: "grown", channels: [
      { node: "tail", path: "rotation", times: [0, 1], values: [...I, ...swing(20)] },
      { node: "tail", path: "scale", times: [0, 1], values: [s, s, s, s * 1.01, s * 1.01, s * 1.01] },
    ] };
    const bytes = editGlbJson(makeAnimalGlb([noisy, grown]), (j) => { (j.nodes as Json[]).find((n) => n.name === "tail")!.scale = [s, s, s]; });
    const r = inspect(bytes);
    expect(r.profile.clipIds).toEqual(["noisy", "grown"]);
    expect(sizedIn(r, "noisy")).toEqual([]);
    expect(sizedIn(r, "grown")).toEqual(["tail"]);
  });

  it("7. names a joint with an empty name as it names one with no name, and the snapshot accepts it", () => {
    const model = load(editGlbJson(makeAnimalGlb(), (j) => { (j.nodes as Json[]).find((n) => n.name === "tail")!.name = ""; }));
    const names = skel(model.profile)!.joints.map((j) => j.name);
    expect(names).toContain("joint-4");
    expect(names).not.toContain("");
    expect(() => stageOf({ a: { model, clip: "run" } })).not.toThrow();
  });
});

describe("review: evaluation", () => {
  it("3. keeps the anchor in place while a turning root blends in", () => {
    const roll: SkClip = { name: "roll", channels: [{ node: "root", path: "rotation", times: [0, 1], values: [...qaxis([0, 0, 1], rad(90)), ...qaxis([0, 0, 1], rad(45))] }] };
    const model = load(makeAnimalGlb([roll]));
    const { input } = stageOf({ a: { model, clip: "roll", heightM: 0.05 } }, 2);
    const p = profileOf(input, "a")!, body = idx(p, "body");
    for (const sec of [0.025, 0.075, 0.12, 0.5, 0.9]) {
      const e = member(input, "a", sec), off = sub(jointWorldPositions(input, "a", e)[body]!, e.world.positionM);
      expect(Math.abs(off[0])).toBeLessThan(1e-9);
    }
  });
});

describe("review: stored profiles and samples", () => {
  const animal = load(makeAnimalGlb());
  const forge = (edit: (p: any, m: any) => void) => {
    const { scene, shots, assets, motion } = stageOf({ a: { model: animal, clip: "run" } });
    const a = structuredClone(assets) as any, m = structuredClone(motion) as any;
    edit(a[animal.profile.digest], m[animal.profile.digest]);
    return refusal({ scene, shots, assets: a, motion: m }).join(" ");
  };

  it("8. refuses a skeleton joint whose bind matrix cannot be inverted", () => {
    expect(forge((p) => { p.rig.skeleton.joints[4].inverseBind = Array(16).fill(0); })).toMatch(/joint "tail" has a broken bind matrix/);
  });

  it("8. refuses replacement samples that never change the pose, and a loop flag the samples do not support", () => {
    expect(forge((_, m) => {
      for (const cj of m.clips[0].joints) for (const k of ["rotation", "translation"]) {
        const v = cj[k];
        if (v) { const w = k === "rotation" ? 4 : 3; for (let i = w; i < v.length; i++) v[i] = v[i % w]; }
      }
    })).toMatch(/clip "run" never changes the pose/);
    expect(forge((_, m) => { m.clips[0].loops = false; })).toMatch(/clip "run" says it does not loop, but its first and last poses match/);
  });
});

describe("review: the read-back sees a short move in a long show", () => {
  it("4. reads the frame where a joint moves most, so a frozen package cannot pass", () => {
    // 15 s: 361 frames, more than the 240 the read-back once spread over. The only leg swing peaks at frame 25.
    const T = 25 / 24;
    const kick: SkClip = { name: "kick", channels: [{ node: "front_l_top", path: "rotation", times: [0, T - 1 / 24, T, T + 1 / 24, 15], values: [...I, ...I, ...swing(57), ...I, ...I] }] };
    const model = load(makeAnimalGlb([kick]));
    const good = stageOf({ a: { model, clip: "kick", heightM: 0.05 } }, 15);
    const frozenScene = structuredClone(good.scene);
    delete frozenScene.beats["shot-run"]!.tracks.a!.moves;
    const frozen = build({ scene: frozenScene, shots: good.shots, assets: good.assets, motion: good.motion });
    const gp = planExport(good.input, good.bytes), fp = planExport(frozen, good.bytes);
    if (!gp.ok || !fp.ok) throw new Error("plan");
    const q = readbackQuery(gp.plan);
    expect(q.frames.length).toBe(gp.plan.data.frames);
    expect(q.frames).toContain(25);
    const rb = expectedReadback(frozen, fp.plan, q);
    const problems = verifyReadback(good.input, gp.plan, q, rb).filter((x) => x !== "the package holds a different version of the stage");
    expect(problems.join(" | ")).toMatch(/a joint of a is turned 5\d\.\d\d degrees from how the stage turns it/);
  });
});

describe("review: a busy member does not crowd out a quiet one's only move", () => {
  it("4. reads a small kick at frame 25 while another member runs and travels the whole show", () => {
    const T = 25 / 24;
    const kick: SkClip = { name: "kick", channels: [{ node: "front_l_top", path: "rotation", times: [0, T - 1 / 24, T, T + 1 / 24, 15], values: [...I, ...I, ...swing(5), ...I, ...I] }] };
    // The busy one: every joint but the root turns about all three axes on its own uneven schedule all show long,
    // large turns with their highs and lows on many different frames.
    const axes: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.6, 0.8, 0], [0, 0.6, 0.8], [0.8, 0, 0.6]];
    const chaos: SkClip = { name: "chaos", channels: ANIMAL_JOINTS.filter((j) => j.parent !== null).map((j, n) => {
      const times = [0, ...Array.from({ length: 29 }, (_, k) => 0.3 + k * 0.5 + n * 0.0417), 15];
      const values = times.flatMap((_, k) => [...qaxis(axes[(n + k) % axes.length]!, rad(((k * 37 + n * 53) % 90) - 45))]);
      return { node: j.name, path: "rotation" as const, times, values };
    }) };
    const kicker = load(makeAnimalGlb([kick])), busy = load(makeAnimalGlb([chaos]));
    const good = stageOf({ r: { model: busy, clip: "chaos", travel: [0.2, 0, 0.3], at: [-0.05, 0, 0] }, k: { model: kicker, clip: "kick", at: [0.05, 0, 0] } }, 15);
    const frozenScene = structuredClone(good.scene);
    delete frozenScene.beats["shot-run"]!.tracks.k!.moves;
    const frozen = build({ scene: frozenScene, shots: good.shots, assets: good.assets, motion: good.motion });
    const gp = planExport(good.input, good.bytes), fp = planExport(frozen, good.bytes);
    if (!gp.ok || !fp.ok) throw new Error("plan");
    const q = readbackQuery(gp.plan);
    expect(q.frames.length).toBe(gp.plan.data.frames);
    expect(q.frames).toContain(25);
    const problems = verifyReadback(good.input, gp.plan, q, expectedReadback(frozen, fp.plan, q)).filter((x) => x !== "the package holds a different version of the stage");
    expect(problems.join(" | ")).toMatch(/a joint of k is turned 5\.\d\d degrees from how the stage turns it/);
  });
});

describe("review round 2: the read-back reads every frame", () => {
  it("A. sees a flag flipped for one frame from 150 to 210 degrees, where only the quaternion's w changes sign", () => {
    // Rest 150 degrees about X; one STEP frame at 210 degrees (frame 135). Both have the same x, y and z.
    const r150 = [...qaxis([1, 0, 0], rad(150))], r210 = [...qaxis([1, 0, 0], rad(210))];
    const flip: SkClip = { name: "flip", channels: [{ node: "flag", path: "rotation", interpolation: "STEP", times: [0, 135 / 24, 136 / 24, 15], values: [...r150, ...r210, ...r150, ...r150] }] };
    const model = load(editGlbJson(makeMachineGlb([flip]), (j) => { (j.nodes as Json[]).find((n) => n.name === "flag")!.rotation = r150; }));
    expect(model.profile.clipIds).toEqual(["flip"]);
    const good = stageOf({ m: { model, clip: "flip", heightM: 0.06 } }, 15);
    const frozenScene = structuredClone(good.scene);
    delete frozenScene.beats["shot-run"]!.tracks.m!.moves;
    const frozen = build({ scene: frozenScene, shots: good.shots, assets: good.assets, motion: good.motion });
    const gp = planExport(good.input, good.bytes), fp = planExport(frozen, good.bytes);
    if (!gp.ok || !fp.ok) throw new Error("plan");
    const q = readbackQuery(gp.plan);
    expect(q.frames).toContain(135);
    const problems = verifyReadback(good.input, gp.plan, q, expectedReadback(frozen, fp.plan, q)).filter((x) => x !== "the package holds a different version of the stage");
    expect(problems.join(" | ")).toMatch(/a joint of m is turned 60\.\d\d degrees from how the stage turns it/);
  });

  it("A. reads every frame of the longest show the stage allows", () => {
    const cast = castScene(2, 30, 60);
    const gp = planExport(cast.input, { [cast.digest]: cast.bytes });
    if (!gp.ok) throw new Error(gp.message);
    expect(gp.plan.data.frames).toBe(60 * 24 + 1);
    expect(readbackQuery(gp.plan).frames).toEqual(Array.from({ length: 60 * 24 + 1 }, (_, i) => i));
  });
});

describe("review round 2: intake", () => {
  it("C. plays the sizes of a cubic scale channel whose keys hold the rest size but whose tangents grow the joint between them", () => {
    // Unit keys at 0 and 1 s with tangents 4 and -4: the tail is twice its size at 0.5 s.
    const swell: SkClip = { name: "swell", channels: [
      { node: "tail", path: "rotation", times: [0, 1], values: [...I, ...swing(20)] },
      { node: "tail", path: "scale", interpolation: "CUBICSPLINE", times: [0, 1], values: [0, 0, 0, 1, 1, 1, 4, 4, 4, -4, -4, -4, 1, 1, 1, 0, 0, 0] },
    ] };
    const flat: SkClip = { name: "flat", channels: [
      { node: "tail", path: "rotation", times: [0, 1], values: [...I, ...swing(20)] },
      { node: "tail", path: "scale", interpolation: "CUBICSPLINE", times: [0, 1], values: [0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0] },
    ] };
    const r = inspect(makeAnimalGlb([swell, flat]));
    expect(r.profile.clipIds).toEqual(["swell", "flat"]);
    expect(sizedIn(r, "swell")).toEqual(["tail"]);
    expect(sizedIn(r, "flat")).toEqual([]);
    // Twice its size halfway, as the curve has it.
    const tail = r.motion.clips[0]!.joints.find((j) => j.joint === "tail")!.scale!;
    expect(tail[3 * 12]).toBeCloseTo(2, 6);
  });
});

describe("review round 3: a bind matrix and a joint size, as read and as stored", () => {
  const diag = (x: number) => [x, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const scaled = (bytes: Uint8Array, name: string, s: number) => editGlbJson(bytes, (j) => {
    for (const n of j.nodes as Json[]) if (n.name === name) n.scale = [s, s, s];
  });

  it("1. keeps a calibrated figure ready, with both clips and an export plan, when a bind value is tiny but the matrix inverts as read", () => {
    const fig = clipFigure();
    const bytes = withInverseBind(fig.bytes, 9, diag(3e-10));
    const r = inspect(bytes);
    expect(r.profile.rig.status).toBe("ready");
    expect(r.profile.clipIds).toEqual(fig.profile.clipIds);
    expect(r.profile.clipIds).toEqual(["raise", "sway"]);
    expect(checkProfile(r.profile.digest, r.profile).ok).toBe(true);
    const st = stageOf({ f: { model: { bytes, profile: r.profile, motion: r.motion }, clip: "raise" } });
    expect(planExport(st.input, st.bytes).ok).toBe(true);
  });

  it("2. refuses a bind matrix that is singular as read, even when rounding would hide it", () => {
    // Upper-left block [[0.1, 1], [0.2, 2]] in float32: the second row is exactly twice the first.
    const m = [0.1, 0.2, 0, 0, 1, 2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const p = inspect(withInverseBind(makeMachineGlb([SWING]), 5, m)).profile;
    expect(p.rig.status).toBe("detected");
    expect(p.rig.status === "detected" && p.rig.reasons[0]).toBe('joint "flag" has a broken bind matrix');
    expect(skel(p)).toBeUndefined();
    expect(p.clipIds).toEqual([]);
    expect(reasonsOf(p)).toEqual({ swing: 'the skeleton cannot be posed: joint "flag" has a broken bind matrix' });
  });

  it("3. does not keep a skeleton the snapshot would refuse: a joint scale that rounds to zero, with its reason on every clip", () => {
    const s = 3e-10;
    const bytes = withInverseBind(scaled(makeMachineGlb([SWING]), "flag", s), 5, invTranslateScale([0.4, 0.5, 0], s));
    const r = inspectGlb(bytes);
    if (!r.ok) throw new Error(r.errors.join("; "));
    const p = r.profile;
    expect(skel(p)).toBeUndefined();
    expect(p.clipIds).toEqual([]);
    expect(reasonsOf(p)).toEqual({ swing: 'the skeleton cannot be posed: joint "flag" is too small to store: its scale rounds to zero' });
    expect(checkProfile(p.digest, p).ok).toBe(true);
  });

  it("3. does not keep a skeleton whose bind matrix stops inverting once stored, and says so on every clip", () => {
    const p = inspect(withInverseBind(makeMachineGlb([SWING]), 5, diag(4e-10))).profile;
    expect(skel(p)).toBeUndefined();
    expect(p.clipIds).toEqual([]);
    expect(reasonsOf(p)).toEqual({ swing: 'the skeleton cannot be posed: joint "flag" has a bind matrix that no longer inverts once stored' });
    expect(checkProfile(p.digest, p).ok).toBe(true);
  });

  it("4. plays cubic scale tangents that grow a tiny joint by 45% between keys that hold its rest size", () => {
    const r = 1e-9;
    const grow: SkClip = { name: "grow", channels: [
      { node: "tail", path: "rotation", times: [0, 2], values: [...I, ...swing(20)] },
      { node: "tail", path: "scale", interpolation: "CUBICSPLINE", times: [0, 2], values: [0, 0, 0, r, r, r, 9e-10, 9e-10, 9e-10, -9e-10, -9e-10, -9e-10, r, r, r, 0, 0, 0] },
    ] };
    const got = inspect(scaled(makeAnimalGlb([grow]), "tail", r));
    expect(got.profile.clipIds).toEqual(["grow"]);
    expect(sizedIn(got, "grow")).toEqual(["tail"]);
  });

  it("4. keeps cubic scale tangents of float noise that leave the size within 1e-4 of rest", () => {
    const noise: SkClip = { name: "noise", channels: [
      { node: "tail", path: "rotation", times: [0, 1], values: [...I, ...swing(20)] },
      { node: "tail", path: "scale", interpolation: "CUBICSPLINE", times: [0, 1], values: [0, 0, 0, 1, 1, 1, 2e-5, 2e-5, 2e-5, -2e-5, -2e-5, -2e-5, 1, 1, 1, 0, 0, 0] },
    ] };
    const got = inspect(makeAnimalGlb([noise]));
    expect(got.profile.clipIds).toEqual(["noise"]);
    expect(sizedIn(got, "noise")).toEqual([]);
  });
});

describe("review: the read-back sees a short move on a figure too", () => {
  it("4. reads the frame where a figure's head flicks in a long show, so a frozen figure package cannot pass", () => {
    // The same gap on a calibrated figure: before, the spread read frames 24 and 26 and missed the flick at frame 25.
    const T = 25 / 24;
    const flick = { name: "flick", channels: [{ joint: "head", path: "rotation" as const, times: [0, T - 1 / 24, T, T + 1 / 24, 15], values: [...I, ...I, ...swing(57), ...I, ...I] }] };
    const fig = clipFigure([flick]);
    expect(fig.profile.rig.status).toBe("ready");
    const good = stageOf({ f: { model: { bytes: fig.bytes, profile: fig.profile, motion: fig.motion }, clip: "flick", heightM: 0.08 } }, 15);
    const frozenScene = structuredClone(good.scene);
    delete frozenScene.beats["shot-run"]!.tracks.f!.moves;
    const frozen = build({ scene: frozenScene, shots: good.shots, assets: good.assets, motion: good.motion });
    const gp = planExport(good.input, good.bytes), fp = planExport(frozen, good.bytes);
    if (!gp.ok || !fp.ok) throw new Error("plan");
    const q = readbackQuery(gp.plan);
    expect(q.frames.length).toBe(gp.plan.data.frames);
    expect(q.frames).toContain(25);
    const problems = verifyReadback(good.input, gp.plan, q, expectedReadback(frozen, fp.plan, q)).filter((x) => x !== "the package holds a different version of the stage");
    expect(problems.join(" | ")).toMatch(/a joint of f is turned 5\d\.\d\d degrees from how the stage turns it/);
  });
});

describe("review round 2: foot sliding stays inside the show", () => {
  it("D. measures only inside the timeline, and refuses an interval that is not finite or runs backwards", () => {
    const animal = load(makeAnimalGlb());
    const paw = idx(animal.profile, "front_l_paw");
    const glide = stageOf({ a: { model: animal, travel: [0.2, 0, 0.3] } }, 2).input;
    const total = timelineOf(glide).totalS;
    // Far past the end: clamped to the last instant, so nothing moves and it returns at once.
    expect(footSlideM(glide, "a", [paw], [{ fromS: 1e16, toS: 1e17 }])).toEqual([[0]]);
    // Clamped at both ends: the same as the whole show.
    expect(footSlideM(glide, "a", [paw], [{ fromS: -5, toS: 1e9 }])).toEqual(footSlideM(glide, "a", [paw], [{ fromS: 0, toS: total }]));
    for (const bad of [{ fromS: Number.NaN, toS: 1 }, { fromS: 0, toS: Number.POSITIVE_INFINITY }, { fromS: 1, toS: 0.5 }]) {
      expect(() => footSlideM(glide, "a", [paw], [bad])).toThrow(/a contact interval must be two finite times, the first not after the second/);
    }
  });
});

describe("review: foot sliding is measured", () => {
  it("10. gives how far chosen feet move sideways over each contact, in metres", () => {
    const animal = load(makeAnimalGlb());
    const paw = idx(animal.profile, "front_l_paw");
    // Legs at rest while the member travels: the paw slides exactly as far as the member moves.
    const glide = stageOf({ a: { model: animal, travel: [0.2, 0, 0.3] } }, 2).input;
    const w = (sec: number) => member(glide, "a", sec).world.positionM;
    const [[s]] = footSlideM(glide, "a", [paw], [{ fromS: at(glide, 0.5), toS: at(glide, 1) }]) as number[][] as [[number]];
    let want = 0;
    for (const sec of [0.5, 0.625, 0.75, 0.875, 1]) { const d: Vec3 = sub(w(sec), w(0.5)); want = Math.max(want, Math.hypot(d[0], d[2])); }
    expect(s).toBeGreaterThan(0.05);
    expect(s).toBeCloseTo(want, 9);
    // Standing still: nothing slides. Two contacts, two feet.
    const still = stageOf({ a: { model: animal } }, 2).input;
    expect(footSlideM(still, "a", [paw, idx(animal.profile, "back_r_paw")], [{ fromS: 0, toS: 1 }, { fromS: 1, toS: 2 }])).toEqual([[0, 0], [0, 0]]);
  });
});
