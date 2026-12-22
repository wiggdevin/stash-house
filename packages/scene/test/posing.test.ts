// Posing contracts: overlay blending (D8), blank shots (D9), hand sockets in centimetre rigs (W1), reach limits (W12).
import { describe, expect, it } from "vitest";
import { check } from "../src/check.ts";
import { bakeIn, evaluate, evaluateIn, newContext, timelineOf } from "../src/evaluate.ts";
import { inspectGlb } from "../src/glb/index.ts";
import { dist, qangle } from "../src/math.ts";
import type { Snapshot } from "../src/types.ts";
import { build } from "./fixtures/build.ts";
import { cleanScene } from "./fixtures/clean.ts";
import { clipScene } from "./fixtures/clip.ts";
import { makeFigureGlb } from "./fixtures/glb-writer.ts";
import { pose } from "./fixtures/proof.ts";

const base = cleanScene();
const at = (input: Snapshot, shotId: string, u: number) => { const b = timelineOf(input).beats.find((x) => x.shotId === shotId)!; return b.startS + u * b.durationS; };
const deg = (a: readonly number[], b: readonly number[]) => (qangle(a as any, b as any) * 180) / Math.PI;
const make = (f: (s: any) => void, shots = base.shots) => { const s = structuredClone(base.scene) as any; f(s); return build({ scene: s, shots, assets: base.profiles }); };

/** A pop is a sudden change of speed: the largest change between consecutive hand steps 1/240 s apart over [t0, t1]
 * (a smooth blend changes its step gradually; a pop shows as one step far larger than the one before). */
function worstStep(input: Snapshot, id: string, hand: "left" | "right", t0: number, t1: number) {
  let worst = 0, prev = evaluate(input, t0).members[id]!.hands![hand].positionM, prevStep: number | null = null;
  for (let t = t0 + 1 / 240; t <= t1; t += 1 / 240) {
    const p = evaluate(input, t).members[id]!.hands![hand].positionM, step = dist(p, prev);
    if (prevStep !== null) worst = Math.max(worst, Math.abs(step - prevStep));
    prev = p; prevStep = step;
  }
  return worst;
}

describe("overlay blending (D8)", () => {
  it("a wave starts and ends exactly at the arm underneath, with no pop in between", () => {
    const plain = make((s) => { s.beats["shot-b"].tracks.bo.moves = []; });
    const input = base.input; // Bo waves from 0.1 to 0.9 of shot b
    for (const u of [0.1, 0.9]) {
      const t = at(input, "shot-b", u);
      expect(dist(evaluate(input, t).members.bo!.hands!.right.positionM, evaluate(plain, t).members.bo!.hands!.right.positionM)).toBeLessThan(1e-9);
    }
    const mid = at(input, "shot-b", 0.5);
    expect(dist(evaluate(input, mid).members.bo!.hands!.right.positionM, evaluate(plain, mid).members.bo!.hands!.right.positionM)).toBeGreaterThan(0.01);
    const step = worstStep(input, "bo", "right", at(input, "shot-b", 0), at(input, "shot-b", 1) - 1e-3);
    console.log(`wave: worst change of hand step ${(step * 1000).toFixed(3)} mm per 1/240 s`);
    expect(step).toBeLessThan(0.0005);
  });

  it("an overlay on a clip blends from the clip's arm and back to it", () => {
    const { scene, shots, assets, motion } = clipScene();
    const waving = structuredClone(scene) as any;
    waving.beats["shot-sway"].tracks.fig.moves.push({ from: 0.2, to: 0.8, kind: "wave", hand: "left" });
    const a = build({ scene, shots, assets, motion }), b = build({ scene: waving, shots, assets, motion });
    for (const u of [0.2, 0.8]) {
      const t = at(a, "shot-sway", u);
      expect(dist(evaluate(a, t).members.fig!.hands!.left.positionM, evaluate(b, t).members.fig!.hands!.left.positionM)).toBeLessThan(1e-9);
    }
    const step = worstStep(b, "fig", "left", at(b, "shot-sway", 0.15), at(b, "shot-sway", 0.85));
    console.log(`wave over a clip: worst change of hand step ${(step * 1000).toFixed(3)} mm per 1/240 s`);
    expect(step).toBeLessThan(0.0005);
  });

  it("shortens the blend for a short move instead of overrunning it", () => {
    // 0.2 s of a 1.5 s shot: the blend is a third of that at each end, so the wave reaches full weight in the middle.
    const input = make((s) => { s.beats["shot-b"].tracks.bo.moves = [{ from: 0.4, to: 0.4 + 0.2 / 1.5, kind: "wave", hand: "right" }]; });
    const plain = make((s) => { s.beats["shot-b"].tracks.bo.moves = []; });
    const t = at(input, "shot-b", 0.4 + 0.1 / 1.5);
    expect(dist(evaluate(input, t).members.bo!.hands!.right.positionM, evaluate(plain, t).members.bo!.hands!.right.positionM)).toBeGreaterThan(0.005);
    expect(worstStep(input, "bo", "right", at(input, "shot-b", 0.35), at(input, "shot-b", 0.6))).toBeLessThan(0.0015);
  });
});

describe("blank shots (D9)", () => {
  it("hold the last solved pose, joints included, all the way through", () => {
    const shots = [base.shots[0]!, { id: "shot-x", title: "", caption: "", durationS: 1, transition: "cut" as const }, base.shots[1]!];
    const input = build({ scene: base.scene, shots, assets: base.profiles });
    const end = evaluate(input, at(input, "shot-x", 0), "out").members.ava!;
    expect(end.jointLocal).toBeDefined();
    for (const u of [0, 0.37, 0.5, 0.999]) {
      const m = evaluate(input, at(input, "shot-x", u)).members.ava!;
      expect(m.world).toEqual(end.world);
      expect(m.jointLocal).toEqual(end.jointLocal);
    }
    // The next shot starts from there: no jump in or out of the blank shot.
    expect(check(input).issues.filter((i) => i.rule === "teleport")).toEqual([]);
  });
});

describe("hand sockets in centimetre rigs (W1)", () => {
  it("puts the hand in the same place whatever unit the rig was exported in", () => {
    const hands = (unitScale: number) => {
      const r = inspectGlb(makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.7, 0.4], unitScale }));
      if (!r.ok) throw new Error(r.errors.join("; "));
      const s = structuredClone(base.scene) as any;
      s.members.ava.source.asset.digest = r.profile.digest;
      s.beats["shot-a"].holds = [{ from: 0, to: 1, objectId: "cake", holderId: "ava", hand: "right", offset: pose([0, 0, 0]) }];
      const input = build({ scene: s, shots: base.shots, assets: { ...base.profiles, [r.profile.digest]: r.profile } });
      return evaluate(input, 1).members;
    };
    const m = hands(1), cm = hands(0.01);
    for (const side of ["left", "right"] as const) {
      expect(dist(cm.ava!.hands![side].positionM, m.ava!.hands![side].positionM)).toBeLessThan(1e-9);
      // 1e-5°: profiles and samples are stored on the 1e-9 grid, and qangle's acos near 1 turns that into ~1e-6°.
      expect(deg(cm.ava!.hands![side].rotation, m.ava!.hands![side].rotation)).toBeLessThan(1e-5);
    }
    expect(dist(cm.cake!.world.positionM, m.cake!.world.positionM)).toBeLessThan(1e-9);
  });
});

describe("reach limits (W12)", () => {
  const reachDiag = (input: Snapshot) => {
    const c = newContext(input);
    bakeIn(c, Array.from({ length: 200 }, (_, k) => (k / 199) * timelineOf(input).totalS));
    return { c, d: [...c.diagnostics.reachShortM.values()] };
  };

  it("reports the real distance left between grip and goal when the target is too far", () => {
    const input = make((s) => {
      s.members.cake.initial = pose([0.04, 0, 0.06]);
      s.beats["shot-b"].tracks.ava = { moves: [{ from: 0, to: 1, kind: "reach", hand: "right", targetId: "cake" }] };
    });
    const { c, d } = reachDiag(input);
    const far = d.find((x) => x.memberId === "ava")!;
    expect(far.kind).toBe("far");
    const t = timelineOf(input).beats[far.shotIndex]!.startS + far.u * timelineOf(input).beats[far.shotIndex]!.durationS;
    const f = evaluateIn(c, t);
    const goal = [0.04, 0.01, 0.06] as const;
    expect(far.shortM).toBeCloseTo(dist(f.members.ava!.hands!.right.positionM, goal as any), 6);
    const msg = check(input).issues.find((i) => i.rule === "reach-out-of-range")!.message;
    expect(msg).toMatch(new RegExp(`stops ${(far.shortM * 1000 >= 10 ? (far.shortM * 100).toFixed(1) + " cm" : (far.shortM * 1000).toFixed(1) + " mm")} short`));
  });

  it("reports the real distance left when the target is too close to fold onto", () => {
    // The cake hovers with its middle on Ava's right shoulder (where she stands after her walk): the arm cannot fold
    // its grip back onto it.
    const input = make((s) => {
      s.members.cake.initial = pose([-0.0363, 0.0542, 0.008]);
      s.beats["shot-b"].tracks.ava = { moves: [{ from: 0, to: 1, kind: "reach", hand: "right", targetId: "cake" }] };
    });
    const { c, d } = reachDiag(input);
    const near = d.find((x) => x.memberId === "ava");
    expect(near?.kind).toBe("near");
    const t = timelineOf(input).beats[near!.shotIndex]!.startS + near!.u * timelineOf(input).beats[near!.shotIndex]!.durationS;
    const goal = [-0.0363, 0.0642, 0.008] as const;
    expect(near!.shortM).toBeCloseTo(dist(evaluateIn(c, t).members.ava!.hands!.right.positionM, goal as any), 6);
    expect(check(input).issues.find((i) => i.rule === "reach-out-of-range")!.message).toMatch(/too close.*ends .* away/);
  });
});
