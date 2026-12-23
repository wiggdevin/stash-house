// Imported clips: sampled once at intake, played by the evaluator at natural speed, and carried into the export.
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { check as checkReport } from "../src/check.ts";
import { exportStage, planExport, readBackUsdz, resolveTools } from "../src/export/index.ts";
import { bake, evaluate, jointWorldPositions, rigOf, timelineOf } from "../src/evaluate.ts";
import { inspectGlb } from "../src/glb/index.ts";
import { dist, qangle, qnorm } from "../src/math.ts";
import { tickOf, TICK_RATE } from "../src/timeline.ts";
import type { Quat, Snapshot, Vec3 } from "../src/types.ts";
import { build, refusal } from "./fixtures/build.ts";
import { clipFigure, clipScene, FIGURE_CLIPS, headQ, HEAD_DEG, raiseQ, swayQ, SWAY_DEG } from "./fixtures/clip.ts";
import { makeFigureGlb } from "./fixtures/glb-writer.ts";
import { lastCode, timeAtCode } from "./fixtures/samples.ts";

const check = (input: Snapshot) => checkReport(input).issues;
const deg = (a: Quat, b: Quat) => (qangle(a, b) * 180) / Math.PI;
const I: Quat = [0, 0, 0, 1];
const { input, scene, shots, assets, motion, fig } = clipScene();
const rig = rigOf(input, "fig")!;
const J = (name: string) => { const k = rig.joints.findIndex((j) => j.name === name); if (k < 0) throw new Error(name); return k; };
const rUpper = J("mixamorig:RightArm"), spine = J("mixamorig:Spine"), head = J("mixamorig:Head"), hips = J("mixamorig:Hips");
const at = (inp: Snapshot, shot: string, sec: number) => timelineOf(inp).beats.find((b) => b.shotId === shot)!.startS + sec;
const local = (inp: Snapshot, t: number, j: number) => evaluate(inp, t).members.fig!.jointLocal![j]!;

describe("clip intake", () => {
  it("samples usable clips at 24 fps into rig-local poses and reports the rest", () => {
    expect(fig.profile.rig.status).toBe("ready");
    expect(fig.profile.clipIds).toEqual(["raise", "sway"]);
    expect(fig.report.clips.map((c) => [c.id, c.usable])).toEqual([["raise", true], ["sway", true], ["still", false]]);
    expect(fig.report.notes.join(" ")).toMatch(/clip "still" has a single frame/);
    const [raise, sway] = fig.motion.clips;
    expect(raise).toMatchObject({ id: "raise", fps: 24, frames: 25, loops: false });
    expect(raise!.durationS).toBeCloseTo(1, 6);
    expect(sway).toMatchObject({ id: "sway", frames: 25, loops: true });
    // The Armature's 0.01 scale is folded in, exactly as rest calibration folds it: same units as Joint.restLocal.
    const h = raise!.joints.find((j) => j.joint === "mixamorig:Hips")!.translation!;
    for (const [k, want] of [[0, [0, 0.95, 0]], [12, [0.3, 0.9, 0]], [24, [0.6, 0.95, 0]]] as const) want.forEach((x, c) => expect(h[3 * k + c]).toBeCloseTo(x, 6));
    rig.joints[hips]!.restLocal.positionM.forEach((x, c) => expect(x).toBeCloseTo([0, 0.95, 0][c]!, 6));
  });

  it("gives duplicate clip names distinct ids", () => {
    const f = clipFigure([FIGURE_CLIPS[0]!, { ...FIGURE_CLIPS[1]!, name: "raise" }]);
    expect(f.profile.clipIds).toEqual(["raise", "raise (2)"]);
  });

  it("skips clips beyond the sample budget instead of refusing the figure", () => {
    const r = inspectGlb(fig.bytes, { maxClipSamples: 60 });
    expect(r.ok && r.profile.clipIds).toEqual(["raise"]);
    expect(r.ok && r.report.notes.join(" ")).toMatch(/clip "sway" is too long/);
  });

  it("refuses malformed clip data", () => {
    const bad = (clip: (typeof FIGURE_CLIPS)[number]) => inspectGlb(makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [1, 1, 1], clips: [clip] }));
    const ch = (o: object) => ({ name: "bad", channels: [{ joint: "head", path: "rotation" as const, times: [0, 0.5, 1], values: [...I, ...I, ...I], ...o }] });
    expect(bad(ch({ interpolation: "CUBICSPLINE" }))).toMatchObject({ ok: false, errors: [expect.stringMatching(/wrong number of values/)] });
    expect(bad(ch({ times: [0, 0.5, 0.5] }))).toMatchObject({ ok: false, errors: [expect.stringMatching(/do not increase/)] });
    expect(bad(ch({ values: [...I, NaN, 0, 0, 1, ...I] }))).toMatchObject({ ok: false, errors: [expect.stringMatching(/not a number/)] });
    expect(bad(ch({ times: [0, Number.NaN, 1] }))).toMatchObject({ ok: false });
    expect(bad(ch({ times: [0, 0.5, Number.POSITIVE_INFINITY] }))).toMatchObject({ ok: false });
    expect(bad(ch({ values: [...I, 0, 0, 0, 0, ...I] }))).toMatchObject({ ok: false, errors: [expect.stringMatching(/zero length/)] });
    expect(bad(ch({ interpolation: "BOUNCY" as never }))).toMatchObject({ ok: false, errors: [expect.stringMatching(/unknown interpolation/)] });
  });
});

describe("clip intake edges (E, G)", () => {
  it("keeps the last STEP key: a 0.7 s clip ends on its final value and does not loop", () => {
    const f = clipFigure([{ name: "turn", channels: [{ joint: "head", path: "rotation", interpolation: "STEP", times: [0, 0.7], values: [...I, ...headQ(60)] }] }]);
    const c = f.motion.clips.find((x) => x.id === "turn")!;
    expect(c.durationS).toBeCloseTo(0.7, 6);
    expect(c.frames).toBe(18);
    const r = c.joints.find((j) => j.joint === "mixamorig:Head")!.rotation!;
    expect(deg(r.slice(4 * (c.frames - 1), 4 * c.frames) as unknown as Quat, headQ(60))).toBeLessThan(1e-4);
    expect(c.loops).toBe(false);
  });
  it("leaves out a clip that drives morph weights, with a note, until morph playback exists", () => {
    const f = clipFigure([{ name: "smile", channels: [
      { joint: "head", path: "rotation", times: [0, 1], values: [...I, ...headQ(20)] },
      { joint: "head", path: "weights", times: [0, 1], values: [0, 1] },
    ] }]);
    expect(f.profile.clipIds).toEqual([]);
    expect(f.report.clips).toEqual([expect.objectContaining({ id: "smile", usable: false })]);
    expect(f.report.notes.join(" ")).toMatch(/clip "smile" changes the shape of a mesh \(morph weights\)/);
  });
});

describe("clip playback", () => {
  // Clip moves blend in and out over their first and last 0.15 s (D8); these checks read the fully weighted middle.
  it("plays a held clip at natural speed: middle, between samples, end, and past the end", () => {
    const r = (sec: number) => local(input, at(input, "shot-raise", sec), rUpper).rotation;
    expect(deg(r(0.5), raiseQ(45))).toBeLessThan(1e-4);
    expect(deg(r(0.27), raiseQ(0.27 * 90))).toBeLessThan(1e-3); // between the 24 fps samples
    expect(deg(r(1), raiseQ(90))).toBeLessThan(1e-4);
    for (const past of [1.25, 1.5, 1.85]) expect(deg(r(past), raiseQ(90))).toBeLessThan(1e-4); // holds the last pose
  });

  it("blends a clip in from the pose underneath it and back out to it", () => {
    const noClip = structuredClone(scene) as any;
    noClip.beats["shot-raise"].tracks.fig.moves = [];
    const plain = build({ scene: noClip, shots, assets, motion });
    const under = (sec: number) => local(plain, at(plain, "shot-raise", sec), rUpper).rotation;
    const r = (sec: number) => local(input, at(input, "shot-raise", sec), rUpper).rotation;
    // At the very start the arm is where it would be without the clip; it reaches the clip by 0.15 s.
    // 1e-5°: profiles and samples are stored on the 1e-9 grid, and qangle's acos near 1 turns that into ~1e-6°.
    expect(deg(r(0), under(0))).toBeLessThan(1e-5);
    expect(deg(r(0.15), raiseQ(0.15 * 90))).toBeLessThan(1e-3);
    // No frame-to-frame pop anywhere in the ramp: steps stay small at 240 samples a second.
    let worst = 0;
    for (let k = 0; k < 48; k++) worst = Math.max(worst, deg(r(k / 240), r((k + 1) / 240)));
    console.log(`clip blend-in: worst step ${worst.toFixed(3)}° per 1/240 s`);
    expect(worst).toBeLessThan(2);
  });

  it("repeats a looping clip and keeps CUBICSPLINE and STEP shapes", () => {
    const sp = (sec: number) => local(input, at(input, "shot-sway", sec), spine).rotation;
    for (const k of [1, 2]) for (const sec of [0.2, 0.25, 0.3]) expect(deg(sp(sec + k), sp(sec))).toBeLessThan(1e-5);
    // Flat tangents: the Hermite curve at a quarter of the span, not a straight slerp (second cycle, past the blend).
    const f = 0.25, h00 = 2 * f ** 3 - 3 * f ** 2 + 1, h01 = -2 * f ** 3 + 3 * f ** 2, q = swayQ(SWAY_DEG);
    const want = qnorm([h01 * q[0], h01 * q[1], h01 * q[2], h00 + h01 * q[3]]);
    expect(deg(sp(1.125), want)).toBeLessThan(1e-4);
    expect(Math.abs(deg(sp(1.125), I) - SWAY_DEG / 4)).toBeGreaterThan(1);
    const hd = (sec: number) => local(input, at(input, "shot-sway", sec), head).rotation;
    expect(deg(hd(0.3), I)).toBeLessThan(1e-6);
    expect(deg(hd(0.6), headQ(HEAD_DEG))).toBeLessThan(1e-6);
    expect(deg(hd(0.9), headQ(HEAD_DEG))).toBeLessThan(1e-6);
  });

  it("keeps the clip's height but drops its horizontal travel", () => {
    const fit = 0.08 / fig.profile.nativeHeight;
    const pelvis = (sec: number) => jointWorldPositions(input, "fig", evaluate(input, at(input, "shot-raise", sec)).members.fig!)[hips]!;
    const p0 = pelvis(0.25), pm = pelvis(0.5), p1 = pelvis(1);
    for (const p of [pm, p1]) { expect(p[0]).toBeCloseTo(p0[0], 9); expect(p[2]).toBeCloseTo(p0[2], 9); }
    expect(p0[1]).toBeCloseTo(0.925 * fit, 9);
    expect(pm[1]).toBeCloseTo(0.9 * fit, 9);
    expect(p1[1]).toBeCloseTo(0.95 * fit, 9);
    expect(evaluate(input, at(input, "shot-raise", 0.5)).members.fig!.world.positionM).toEqual(scene.members.fig!.initial.positionM);
  });

  it("keeps a held object in a clip-driven hand", () => {
    const hand = (sec: number) => evaluate(input, at(input, "shot-raise", sec)).members.fig!.hands!.right.positionM;
    for (const sec of [0, 0.3, 0.5, 0.9, 1.5]) {
      const f = evaluate(input, at(input, "shot-raise", sec));
      expect(f.members.cup!.heldBy).toBe("fig");
      expect(dist(f.members.cup!.world.positionM, f.members.fig!.hands!.right.positionM)).toBeLessThan(1e-9);
    }
    expect(dist(hand(0), hand(1))).toBeGreaterThan(0.015);
  });

  it("gives the same pose on direct seek as after playing up to it", () => {
    const t = at(input, "shot-sway", 1.37);
    const direct = evaluate(clipScene().input, t);
    const played = clipScene().input;
    for (const s of bake(played).times) if (s < t) evaluate(played, s);
    expect(evaluate(played, t)).toEqual(direct);
    const b = bake(input), k = 40;
    expect(b.members.fig!.jointLocal![k]).toEqual(evaluate(input, b.times[k]!).members.fig!.jointLocal);
  });

  it("puts the samples in the revision", () => {
    expect(build({ scene, shots, assets, motion: structuredClone(motion) }).revision).toBe(input.revision);
    const changed = structuredClone(motion) as any;
    changed[fig.profile.digest].clips[0].joints.find((j: any) => j.joint === "mixamorig:RightArm").rotation[5] += 1e-6;
    expect(build({ scene, shots, assets, motion: changed }).revision).not.toBe(input.revision);
    expect(build({ scene, shots, assets }).revision).not.toBe(input.revision);
  });

  it("stands still and says why when the samples are missing", () => {
    const { input: bare } = clipScene(false);
    const noClip = structuredClone(scene) as any;
    for (const b of Object.values(noClip.beats) as any[]) b.tracks.fig.moves = [];
    const plain = build({ scene: noClip, shots, assets });
    for (const t of [0.5, 1.5, 3.1]) expect(evaluate(bare, t).members.fig!.jointLocal).toEqual(evaluate(plain, t).members.fig!.jointLocal);
    const issues = check(bare).filter((i) => i.rule === "clip-unsupported");
    expect(issues.map((i) => i.shotId)).toEqual(["shot-raise", "shot-sway"]);
    expect(issues[0]!.message).toMatch(/no usable animation called “raise”.*stand still/);
    expect(check(input).filter((i) => i.rule === "clip-unsupported" || i.rule === "cannot-animate")).toEqual([]);
  });

  it("refuses broken or mismatched motion when the snapshot is built, so evaluation never meets it", () => {
    const breakers: [RegExp, (m: any) => void][] = [
      [/belong to another file/, (m) => { m.digest = "another-asset"; }],
      [/do not match the frame count/, (m) => { m.clips[0].joints[0].rotation?.pop(); m.clips[0].joints[0].translation?.pop(); }],
      [/finite numbers/, (m) => { const j = m.clips[0].joints.find((x: any) => x.rotation); j.rotation[2] = Number.NaN; }],
      [/at least two frames/, (m) => { m.clips[0].frames = 1; }],
    ];
    for (const [why, breakIt] of breakers) {
      const broken = structuredClone(motion) as any;
      breakIt(broken[fig.profile.digest]);
      expect(refusal({ scene, shots, assets, motion: broken }).join(" ")).toMatch(why);
    }
  });
});

const KNOWN_BLENDER = ["/Applications/Blender.app/Contents/MacOS/Blender"];
const blenderPath = process.env.STASH_BLENDER_PATH ?? KNOWN_BLENDER.find(existsSync);
const usdcheckerPath = process.env.STASH_USDCHECKER_PATH ?? ["/usr/bin/usdchecker"].find(existsSync);
const tools = resolveTools({ blenderPath, usdcheckerPath });
if (!tools.blender) console.warn("SKIPPED clip export: Blender not found (set STASH_BLENDER_PATH)");

describe.skipIf(!tools.blender)("clip export (Blender)", () => {
  it("carries the clip motion into the USDZ", async () => {
    const { cup } = clipScene();
    const r = await exportStage(input, { [fig.profile.digest]: fig.bytes, [cup.profile.digest]: cup.bytes }, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 });
    if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${r.status}: ${r.message}`);
    expect(r.status).toBe(tools.usdchecker ? "ok" : "unvalidated");
    if (tools.usdchecker) expect(r.validation.state).toBe("passed");
    const key = r.plan.keys.fig!, m = r.plan.data.members.find((x) => x.id === "fig")!;
    if (m.kind !== "model" || !m.joints) throw new Error("the figure was exported without its skeleton");
    const js = [rig.arms.right.end, rig.arms.left.end, head, rig.legs.left.end];
    const names = js.map((j) => m.joints!.names[j]!);
    const frames = [0, 6, 12, 24, 36, 48, 54, 60, 72, 90, lastCode(r.plan)];
    const rb = await readBackUsdz(r.usdz, { frames, shapeFrames: [], members: { [key]: names, [r.plan.keys.cup!]: [] } }, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    const mpu = rb.readback.meta.metersPerUnit;
    let err = 0;
    for (const k of frames) {
      const e = evaluate(input, timeAtCode(r.plan, k)).members.fig!, jw = jointWorldPositions(input, "fig", e);
      names.forEach((n, i) => { err = Math.max(err, dist(rb.readback.members[key]!.frames[String(k)]!.joints[n]!.slice(0, 3).map((x) => x * mpu) as unknown as Vec3, jw[js[i]!]!)); });
    }
    const hand = frames.map((k) => rb.readback.members[key]!.frames[String(k)]!.joints[names[0]!]! as unknown as Vec3);
    const travel = Math.max(...hand.map((p) => dist(p, hand[0]!))) * mpu;
    console.log(`clip export: evaluator vs USDZ ${(err * 1e6).toFixed(2)} um, right hand travels ${(travel * 1000).toFixed(1)} mm, ${(r.bytes / 1024).toFixed(1)} KB`);
    expect(err).toBeLessThan(1e-4);
    expect(travel).toBeGreaterThan(0.015);
  }, 300_000);
});

describe("between frames: keys and edges that fall off the 24 fps grid", () => {
  // The head snaps (STEP) at 0.52 s of the raise, 12.48 frames in; the cup comes into view 0.525 s into the sway,
  // 60.6 frames into the show. Neither lands on a frame.
  const SNAP_S = 0.52;
  const snap = { name: "raise", channels: [...FIGURE_CLIPS[0]!.channels, { joint: "head", path: "rotation" as const, interpolation: "STEP" as const, times: [0, SNAP_S, 1], values: [I, headQ(60), headQ(60)].flatMap((q) => [...q]) }] };
  const s = clipScene(true, [snap, FIGURE_CLIPS[1]!]);
  const sway = s.scene.beats["shot-sway"]!;
  const scene = { ...s.scene, beats: { ...s.scene.beats, "shot-sway": { ...sway, tracks: { ...sway.tracks, cup: { visibility: [{ at: 0, shown: false }, { at: 0.21, shown: true }] } } } } };
  const inp = build({ scene, shots: s.shots, assets: s.assets, motion: s.motion });
  const hd = (t: number) => evaluate(inp, t).members.fig!.jointLocal![head]!.rotation;
  const plan = (() => { const p = planExport(inp, { [s.fig.profile.digest]: s.fig.bytes, [s.cup.profile.digest]: s.cup.bytes }); if (!p.ok) throw new Error(p.message); return p.plan; })();

  it("holds a STEP key until its own time, not until the frame after it", () => {
    const t = at(inp, "shot-raise", SNAP_S);
    expect(deg(hd(t - 2e-3), hd(at(inp, "shot-raise", 0.45)))).toBeLessThan(1e-6);
    expect(deg(hd(t + 2e-3), hd(at(inp, "shot-raise", 0.6)))).toBeLessThan(1e-6);
    expect(deg(hd(t - 2e-3), hd(t + 2e-3))).toBeCloseTo(60, 3);
    // The package writes the pose before one tick ahead of the key's own tick, then the pose after at it.
    const tick = tickOf(t), k = plan.samples.findIndex((x) => x.tick === tick);
    expect(k).toBeGreaterThan(0);
    expect(plan.samples[k - 1]!.tick).toBe(tick - 1);
  });

  it("shows a member at its own instant and writes the jump there, so it never grows in between frames", () => {
    const b = timelineOf(inp).beats.find((x) => x.shotId === "shot-sway")!, t = b.startS + 0.21 * b.durationS, code = t * 24;
    expect(code % 1).toBeGreaterThan(0.1);
    // A time is read as its nearest tick: a tick before the instant is before it, under half a tick off is the instant.
    expect(evaluate(inp, t - 1 / TICK_RATE).members.cup!.shown).toBe(false);
    expect(evaluate(inp, t - 0.4 / TICK_RATE).members.cup!.shown).toBe(true);
    expect(evaluate(inp, t + 2e-4).members.cup!.shown).toBe(true);
    const tick = tickOf(t), k = plan.samples.findIndex((x) => x.tick === tick);
    expect(k).toBeGreaterThan(0);
    // The two sides of the jump, one tick apart: hidden just before, shown at the instant; the frames around it agree.
    const cup = plan.baked.members.cup!, frame = (f: number) => plan.samples.findIndex((x) => x.code === f);
    expect(plan.samples[k - 1]!.tick).toBe(tick - 1);
    expect([cup.shown[k - 1], cup.shown[k]]).toEqual([false, true]);
    expect(cup.shown[frame(Math.floor(code))]).toBe(false);
    expect(cup.shown[frame(Math.ceil(code))]).toBe(true);
  });
});
