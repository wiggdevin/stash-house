// One clock for every jump. Every time is read once as its nearest tick (1/24,000 s) for the evaluator, the planner,
// clip intake and the read-back alike, so a float32 key just after a frame is applied at that frame's tick, the package
// writes both sides of it, and the read-back checks joints between frames too. Also: a jump at the show's end, stepped pulses between samples, every
// drawn corner found in the package, weight sets glTF allows, answers matched by position, and work limits that count
// the holds.
import { describe, expect, it } from "vitest";
import { checkMotion } from "../src/assets.ts";
import { evaluate, timelineOf } from "../src/evaluate.ts";
import { expectedReadback, keyedReadback, MAX_JOINT_FRAMES, parseReadback, planExport, readbackQuery, samplesOf, verifyReadback, type ExportPlan, type Readback } from "../src/export/index.ts";
import { inspectGlb } from "../src/glb/index.ts";
import { qangle, qaxis, slerp } from "../src/math.ts";
import { tickOf, TICK_RATE } from "../src/timeline.ts";
import type { Quat, Snapshot } from "../src/types.ts";
import { load, makeMachineGlb, stageOf, type SkClip } from "./fixtures/animal.ts";
import { build } from "./fixtures/build.ts";
import { castScene, clipFigure, clipScene, FIGURE_CLIPS, headQ } from "./fixtures/clip.ts";
import { editGlbJson, type Json } from "./fixtures/glb-writer.ts";
import { framesOnly, sampleAt } from "./fixtures/samples.ts";

const I: Quat = [0, 0, 0, 1];
const deg = (q: Quat) => (qangle(q, I) * 180) / Math.PI;
const planned = (input: Snapshot, bytes: Record<string, Uint8Array>): ExportPlan => {
  const p = planExport(input, bytes);
  if (!p.ok) throw new Error(p.message);
  return p.plan;
};
/** The figure turns its head 90 degrees at once at 52/24 s, written as a float32 key (frame 52.0000019), in a 3 s shot. */
function stepAtFrame52() {
  const raise = { name: "raise", channels: [...FIGURE_CLIPS[0]!.channels, { joint: "head", path: "rotation" as const, interpolation: "STEP" as const, times: [0, 52 / 24, 3], values: [I, headQ(90), headQ(90)].flatMap((q) => [...q]) }] };
  const s = clipScene(true, [raise, FIGURE_CLIPS[1]!]);
  const shots = s.shots.map((x) => (x.id === "shot-raise" ? { ...x, durationS: 3 } : x));
  const input = build({ scene: s.scene, shots, assets: s.assets, motion: s.motion });
  const bytes = { [s.fig.profile.digest]: s.fig.bytes, [s.cup.profile.digest]: s.cup.bytes };
  const head = (input.assets[s.fig.profile.digest]!.rig as unknown as { rig: { joints: { name: string }[] } }).rig.joints.findIndex((j) => /head$/i.test(j.name));
  return { input, bytes, head };
}

describe("one instant for every jump (B1)", () => {
  it("reads every time as its nearest tick, 1/24,000 s, one thousandth of a frame", () => {
    expect(TICK_RATE).toBe(24_000);
    expect(Math.fround(52 / 24) * 24).toBeCloseTo(52.0000019, 6);
    expect(tickOf(Math.fround(52 / 24))).toBe(52_000);
    expect(tickOf(52 / 24 + 2 / TICK_RATE)).toBe(52_002);
    expect(tickOf(1 + 0.666667)).toBe(40_000);
    expect(tickOf(0.500101)).toBe(12_002);
  });

  it("holds a float32 STEP key just after frame 52 at frame 52, where the evaluator applies it", () => {
    const { input, bytes, head } = stepAtFrame52();
    const plan = planned(input, bytes);
    const hd = (t: number) => deg(evaluate(input, t).members.fig!.jointLocal![head]!.rotation);
    expect(hd(52 / 24)).toBeCloseTo(90, 1);
    expect(hd(51.5 / 24)).toBeCloseTo(0, 6);
    // The package writes the jump inside one tick: the pose before at tick 51,999, the pose after at 52,000.
    expect(plan.samples.filter((x) => Math.abs(x.code - 52) < 1)).toEqual([{ tick: 51_999, code: 51.999 }, { tick: 52_000, code: 52 }]);
    // Both package samples around 51.5 hold the pose from before, so a player joining them shows 0 degrees there.
    const all = samplesOf(plan), lo = all.filter((x) => x.code <= 51.5).at(-1)!, hi = all.find((x) => x.code > 51.5)!;
    expect([lo.code, hi.code]).toEqual([51, 51.999]);
    for (const x of [lo, hi]) expect(deg(x.baked.members.fig!.jointLocal![x.k]![head]!.rotation)).toBeCloseTo(0, 6);
  });

  it("holds a visibility change at u=0.666667 of a one-second shot at the frame it lands on, not refusing it", () => {
    const s = clipScene();
    const sway = s.scene.beats["shot-sway"]!;
    const shots = s.shots.map((x) => (x.id === "shot-sway" ? { ...x, durationS: 1 } : x));
    const scene = { ...s.scene, beats: { ...s.scene.beats, "shot-sway": { ...sway, tracks: { ...sway.tracks, cup: { visibility: [{ at: 0, shown: false }, { at: 0.666667, shown: true }] } } } } };
    const input = build({ scene, shots, assets: s.assets, motion: s.motion });
    const plan = planned(input, { [s.fig.profile.digest]: s.fig.bytes, [s.cup.profile.digest]: s.cup.bytes });
    expect((timelineOf(input).beats[1]!.startS + 0.666667) * 24).toBeCloseTo(64.000008, 5);
    expect(plan.samples).toContainEqual({ tick: 63_999, code: 63.999 });
    expect(plan.samples).toContainEqual({ tick: 64_000, code: 64 });
    expect(evaluate(input, 64 / 24).members.cup!.shown).toBe(true);
    expect(evaluate(input, 63.9 / 24).members.cup!.shown).toBe(false);
    expect(plan.baked.members.cup!.shown[sampleAt(plan, 63.999)]).toBe(false);
    expect(plan.baked.members.cup!.shown[sampleAt(plan, 64)]).toBe(true);
  });

  it("checks joints between frames: a package that moves a stepped head through a jump is refused, the held one passes", () => {
    const { input, bytes, head } = stepAtFrame52();
    const plan = planned(input, bytes);
    // A player joins neighbouring samples; for the head (its parents do not move here) that is its turn slerped.
    const asPlayed = (p: ExportPlan) => {
      const q = readbackQuery(p), rb = expectedReadback(input, p, q) as Readback, m = rb.members[p.keys.fig!]!;
      const fig = p.data.members.find((x) => x.key === p.keys.fig)!, name = fig.kind === "model" ? fig.joints!.names[head]! : "";
      for (const code of q.between!) {
        const lo = q.frames.filter((c) => c < code).at(-1)!, hi = q.frames.find((c) => c > code)!, f = (code - lo) / (hi - lo);
        const a = m.frames[String(lo)]!.joints[name]!, b = m.frames[String(hi)]!.joints[name]!;
        const turn = slerp(a.slice(3, 7) as unknown as Quat, b.slice(3, 7) as unknown as Quat, f);
        m.between[String(code)]!.joints[name] = [...m.between[String(code)]!.joints[name]!.slice(0, 3), ...turn] as never;
      }
      return verifyReadback(input, p, q, rb).filter((x) => x !== "the package holds a different version of the stage");
    };
    expect(asPlayed(plan)).toEqual([]);
    // The same stage written at whole frames only: the head turns through 45 degrees at 51.5 where the stage shows 0.
    // Its sample table is not the show's, which the read-back recomputes from the stage and refuses.
    expect(asPlayed(framesOnly(plan)).join(" | ")).toMatch(/the package's samples are not the ones the stage's show has \(its frames, its end and both sides of every jump\)/);
  });
});

describe("a jump at either end of the show (B3)", () => {
  const withCup = (visibility: { at: number; shown: boolean }[], shot: "shot-raise" | "shot-sway") => {
    const s = clipScene();
    const beat = s.scene.beats[shot]!;
    const scene = { ...s.scene, beats: { ...s.scene.beats, [shot]: { ...beat, tracks: { ...beat.tracks, cup: { visibility } } } } };
    const input = build({ scene, shots: s.shots, assets: s.assets, motion: s.motion });
    return { input, plan: planned(input, { [s.fig.profile.digest]: s.fig.bytes, [s.cup.profile.digest]: s.cup.bytes }) };
  };
  it("holds a member hidden at the very end of the show at its last frame", () => {
    const { input, plan } = withCup([{ at: 1, shown: false }], "shot-sway");
    const end = plan.samples.at(-1)!;
    expect(plan.samples.slice(-2)).toEqual([{ tick: end.tick - 1, code: end.code - 1e-3 }, end]);
    expect(evaluate(input, timelineOf(input).totalS).members.cup!.shown).toBe(false);
    expect(plan.baked.members.cup!.shown.at(-1)).toBe(false);
    expect(plan.baked.members.cup!.shown.at(-2)).toBe(true);
  });
  it("needs no hold for a member hidden at the very start", () => {
    const { plan } = withCup([{ at: 0, shown: false }], "shot-raise");
    expect(plan.samples[1]!.tick).toBe(1000);
    expect(plan.baked.members.cup!.shown[0]).toBe(false);
  });
});

describe("stepped pulses between samples are motion (B4)", () => {
  const sw = (d: number): Quat => qaxis([1, 0, 0], (d * Math.PI) / 180);
  const pulse: SkClip = { name: "pulse", channels: [{ node: "lower", path: "rotation", interpolation: "STEP", times: [0, 0.51, 0.53, 1], values: [sw(0), sw(60), sw(0), sw(0)].flatMap((q) => [...q]) }] };
  it("keeps a clip whose only motion is a 20 ms STEP pulse, plays it, and stores it", () => {
    const m = load(makeMachineGlb([pulse]));
    expect(m.profile.clipIds).toEqual(["pulse"]);
    const { input } = stageOf({ a: { model: m, clip: "pulse" } }, 1);
    const lower = (input.assets[m.profile.digest]!.rig as unknown as { skeleton: { joints: { name: string }[] } }).skeleton.joints.findIndex((j) => j.name === "lower");
    const at = (t: number) => deg(evaluate(input, t).members.a!.jointLocal![lower]!.rotation);
    expect(at(0.52)).toBeCloseTo(60, 3);
    expect([at(0.5), at(0.54)].map((x) => Math.round(x))).toEqual([0, 0]);
    // The stored form (assets.ts) judges it the same way.
    const stored = checkMotion(m.profile.digest, JSON.parse(JSON.stringify(m.motion)), m.profile);
    expect(stored.ok).toBe(true);
  });
});

describe("every drawn corner is found in the package (B5)", () => {
  /** A cup (a box) and a figure; the cup's corners as the package would read them. */
  const cupPlan = () => {
    const s = clipScene();
    const plan = planned(s.input, { [s.fig.profile.digest]: s.fig.bytes, [s.cup.profile.digest]: s.cup.bytes });
    const q = readbackQuery(plan), rb = expectedReadback(s.input, plan, q) as Readback, key = plan.keys.cup!;
    return { s, plan, q, rb, key };
  };
  it("refuses a box with every copy of one corner moved onto another: outline and every point still right", () => {
    const { s, plan, q, rb, key } = cupPlan();
    expect(verifyReadback(s.input, plan, q, rb)).toEqual([]);
    const m = rb.members[key]!;
    for (const f of q.shapeFrames) {
      expect(m.pointsAll[String(f)]).toBe(true);
      const ps = m.points[String(f)]!, a = ps[0]!;
      const b = ps.find((p) => [0, 1, 2].filter((c) => Math.abs(p[c]! - a[c]!) > 1e-9).length === 1)!;
      m.points[String(f)] = ps.map((p) => (p === a ? [...b] : p)) as never;
    }
    const problems = verifyReadback(s.input, plan, q, rb).join(" | ");
    expect(problems).not.toMatch(/drawn points of the cup are up to/);
    expect(problems).toMatch(/1 corners its own skinning draws have no drawn point of the cup within \d+\.\d\d mm in the package at frame 0/);
  });
  it("refuses a model whose drawn points were not measured", () => {
    const { s, plan, q, rb, key } = cupPlan();
    rb.members[key]!.points[String(q.shapeFrames[1])] = [];
    delete (rb.members[key]!.pointsAll as Record<string, boolean>)[String(q.shapeFrames[2])];
    expect(verifyReadback(s.input, plan, q, rb).join(" | ")).toMatch(/the drawn points of the cup were not measured in the package at 2 of the checked frames/);
  });
});

describe("read-back answers are matched by position, not by how a number is written (W7)", () => {
  it("keys a time code that Python writes as 2.4e-05 by the query's own code", () => {
    const q = { frames: [0, 2.4e-5, 1], between: [1.2e-5], shapeFrames: [0], members: { member_0: [] } };
    const placed = (x: number) => ({ pos: [x, 0, 0], rot: [0, 0, 0, 1], scale: [1, 1, 1], hidden: 0, joints: {} });
    const raw = {
      meta: { upAxis: "Y", metersPerUnit: 1, timeCodesPerSecond: 24, startTimeCode: 0, endTimeCode: 1, defaultPrim: "/root", revision: null, roots: ["member_0"], meshesOutside: 0 },
      members: { member_0: { meshes: 1, faces: 1, boundMeshes: 0, memberId: "a", text: null, shapes: [null], points: [[]], pointsAll: [true], frames: [placed(0), placed(1), placed(2)], between: [placed(3)], flips: 0, eulers: 0 } },
    };
    const r = parseReadback(keyedReadback(raw, q));
    if (!r.ok) throw new Error(r.message);
    expect(String(2.4e-5)).toBe("0.000024");
    expect(Object.keys(r.readback.members.member_0!.frames).sort()).toEqual(["0", "0.000024", "1"]);
    expect(r.readback.members.member_0!.frames[String(2.4e-5)]!.pos[0]).toBe(1);
    expect(r.readback.members.member_0!.between[String(1.2e-5)]!.pos[0]).toBe(3);
    const short = { ...raw, members: { member_0: { ...raw.members.member_0, frames: [placed(0)] } } };
    expect(parseReadback(keyedReadback(short, q))).toEqual({ ok: false, message: "the readback is malformed: member member_0 answers 1 frames for 3 asked" });
  });
});

describe("joint weights glTF allows (W6)", () => {
  const edited = (edit: (prim: Json, json: Json) => void) => editGlbJson(clipFigure().bytes, (j) => {
    const prim = ((j.meshes as Json[]).find((m) => ((m.primitives as Json[])[0]!.attributes as Json).JOINTS_0 !== undefined)!.primitives as Json[])[0]!;
    edit(prim, j);
  });
  const errors = (bytes: Uint8Array) => { const r = inspectGlb(bytes); return r.ok ? "accepted" : r.errors.join(" | "); };
  it("refuses a weight set after a gap", () => {
    expect(errors(edited((p) => { const a = p.attributes as Json; a.WEIGHTS_2 = a.WEIGHTS_0; a.JOINTS_2 = a.JOINTS_0; }))).toMatch(/joint-weight sets skip set 1 \(they must be numbered from 0 with no gaps\)/);
  });
  it("refuses a shape on a skinned object with no influences", () => {
    expect(errors(edited((p) => { const a = p.attributes as Json; delete a.JOINTS_0; delete a.WEIGHTS_0; }))).toMatch(/a shape on a skinned object has no joint weights/);
  });
  it("refuses joint numbers that are not whole numbers, and weights of a type glTF does not allow", () => {
    expect(errors(edited((p) => { const a = p.attributes as Json; a.JOINTS_0 = a.WEIGHTS_0; }))).toMatch(/joint numbers must be four whole numbers per vertex/);
    expect(errors(edited((p) => { const a = p.attributes as Json; a.WEIGHTS_0 = a.JOINTS_0; }))).toMatch(/joint weights must be four floats or normalized unsigned bytes or shorts/);
    // glTF allows normalized only on integer types: a float weight set marked normalized is refused.
    expect(errors(edited((p, j) => { (j.accessors as Json[])[(p.attributes as Json).WEIGHTS_0 as number]!.normalized = true; }))).toMatch(/joint weights must be four floats or normalized unsigned bytes or shorts/);
  });
});

describe("work limits count what is built (B2, W9)", () => {
  it("plans an 88-joint rig with spread weights over four 15 s shots without overflowing the stack", () => {
    const c = castScene(1, 88, 60, { spreadWeights: true });
    const p = planExport(c.input, { [c.digest]: c.bytes });
    if (!p.ok) throw new Error(p.message);
    expect(p.plan.baked.times.length).toBe(1441);
  }, 120_000);

  it("charges both sides of every jump to the joint-frame budget before building them", () => {
    // Eight figures of 70 joints for 1 s: 14,000 joint-frames at whole frames, 538,720 with both sides of 469 stepped
    // jumps (962 samples: one jump lands on a whole frame, which it shares).
    const times = Array.from({ length: 471 }, (_, k) => k / 470);
    const wave = { name: "wave", channels: [{ joint: "head", path: "rotation" as const, interpolation: "STEP" as const, times, values: times.flatMap((_, k) => [...headQ(k % 2 && k < 470 ? 10 : 0)]) }] };
    const c = castScene(8, 70, 1, { clips: [wave] });
    expect(560 * 962).toBeGreaterThan(MAX_JOINT_FRAMES);
    const p = planExport(c.input, { [c.digest]: c.bytes });
    expect(!p.ok && p.message).toMatch(/too much motion for one AR file: 560 figure joints over 25 frames and both sides of 469 jumps \(962 samples\) is more than the 520000 joint-frames a package can carry\. Use fewer cuts, shows and hides or stepped keys, or use fewer figures or figures with fewer joints\./);
  }, 120_000);
});
