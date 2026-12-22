import { describe, expect, it } from "vitest";
import { bake, evaluate, jointWorldPositions, rigOf, timelineOf } from "../src/evaluate.ts";
import { dist, lerp, qangle } from "../src/math.ts";
import type { Vec3 } from "../src/types.ts";
import { build } from "./fixtures/build.ts";
import { proofScene } from "./fixtures/proof.ts";

const { input } = proofScene();
const tl = timelineOf(input);
const at = (shot: string, u: number) => { const b = tl.beats.find((x) => x.shotId === shot)!; return b.startS + u * b.durationS; };

describe("evaluate on the proof scene", () => {
  it("orders beats by the shot snapshot and adds an explicit final sample", () => {
    expect(tl.beats.map((b) => b.shotId)).toEqual(["shot-walk", "shot-wave", "shot-hand"]);
    expect(tl.totalS).toBeCloseTo(6.1, 9);
    const b = bake(input);
    expect(b.times.length).toBe(Math.ceil(6.1 * 24) + 1);
    expect(b.times.at(-1)).toBe(6.1);
    expect(b.times.at(-2)).toBeCloseTo(146 / 24, 9);
    // bake is evaluate sampled: same numbers at every frame.
    for (const k of [0, 50, b.times.length - 1]) expect(b.members.bo!.world[k]).toEqual(evaluate(input, b.times[k]!).members.bo!.world);
  });

  it("keeps the held key in the hand and hands it over without a jump", () => {
    for (const t of [0.5, 2.5, at("shot-hand", 0.3)]) {
      const f = evaluate(input, t);
      expect(f.members.key!.heldBy).toBe("ava");
      expect(dist(f.members.key!.world.positionM, f.members.ava!.hands!.right.positionM)).toBeLessThan(1e-9);
    }
    // The instant of the switch seen from both sides: the end of Ava's hold and the start of Bo's.
    const t = at("shot-hand", 0.5);
    const before = evaluate(input, t, "out"), after = evaluate(input, t);
    expect(before.members.key!.heldBy).toBe("ava");
    expect(after.members.key!.heldBy).toBe("bo");
    const jump = dist(before.members.key!.world.positionM, after.members.key!.world.positionM);
    const turn = (qangle(before.members.key!.world.rotation, after.members.key!.world.rotation) * 180) / Math.PI;
    console.log(`handover: key moves ${(jump * 1000).toFixed(4)} mm and turns ${turn.toFixed(4)}° at the switch`);
    expect(jump).toBeLessThan(1e-9);
    expect(turn).toBeLessThan(1e-6);
  });

  it("reaches the meeting point with both rest poses (hand error)", () => {
    const f = evaluate(input, at("shot-hand", 0.45));
    const a = f.members.ava!.world.positionM, b = f.members.bo!.world.positionM;
    const mid = lerp(a, b, 0.5);
    const goal: Vec3 = [mid[0], 0.6 * Math.min(0.08, 0.075), mid[2]];
    const errA = dist(f.members.ava!.hands!.right.positionM, goal), errB = dist(f.members.bo!.hands!.left.positionM, goal);
    console.log(`hand error: arms-out ${(errA * 1000).toFixed(3)} mm, arms-down ${(errB * 1000).toFixed(3)} mm`);
    expect(errA).toBeLessThan(0.0001);
    expect(errB).toBeLessThan(0.0001);
  });

  // Ava (arms-out rest, one naming scheme) walks in the proof scene; a variant walks Bo (arms-down, another scheme).
  const boWalks = (() => {
    const scene = structuredClone(input.scene) as any;
    const b0 = input.scene.members.bo!.initial;
    scene.beats["shot-walk"].tracks.bo = { poses: [{ at: 0.9, positionM: [b0.positionM[0], 0, b0.positionM[2] + 0.04], rotation: b0.rotation }], moves: [{ from: 0, to: 1, kind: "walk" }] };
    return build({ scene, shots: input.shots, assets: input.assets });
  })();
  for (const [id, inp] of [["ava", input], ["bo", boWalks]] as const) {
    it(`plants feet while walking (foot slide, ${id})`, () => {
      const rig = rigOf(inp, id)!;
      const b = bake(inp);
      const walkEnd = timelineOf(inp).beats[0]!.endS;
      const rest = (inp.scene.members[id]!.heightM / 1.8) * 0.08; // ankle height at rest, metres
      let worst = 0, samples = 0;
      for (const side of ["left", "right"] as const) {
        const ankle = rig.legs[side].end;
        let prev: Vec3 | null = null;
        for (let k = 0; k < b.times.length && b.times[k]! < walkEnd; k++) {
          const t = b.times[k]!;
          // Skip the ramps at both ends of the walk, where feet blend to and from the standing pose.
          if (t < 0.25 || t > walkEnd - 0.25) { prev = null; continue; }
          const p = jointWorldPositions(inp, id, evaluate(inp, t).members[id]!)[ankle]!;
          // Planted frames are the ones where the ankle sits at its rest height (a swinging foot is lifted).
          if (prev && Math.abs(p[1] - rest) < 2e-6 && Math.abs(prev[1] - rest) < 2e-6) {
            worst = Math.max(worst, Math.hypot(p[0] - prev[0], p[2] - prev[2]));
            samples++;
          }
          prev = p;
        }
      }
      console.log(`foot slide while planted (${id}): worst ${(worst * 1e6).toFixed(2)} um per frame over ${samples} frames`);
      expect(samples).toBeGreaterThan(10);
      expect(worst).toBeLessThan(0.0001);
      // It really walked: the root travelled and a foot was lifted somewhere in between.
      const startP = evaluate(inp, 0).members[id]!.world.positionM, endP = evaluate(inp, walkEnd - 1e-6).members[id]!.world.positionM;
      expect(dist(startP, endP)).toBeGreaterThan(0.03);
      const lifts = b.times.filter((t) => t < walkEnd).map((t) => jointWorldPositions(inp, id, evaluate(inp, t).members[id]!)[rig.legs.left.end]![1] - rest);
      expect(Math.max(...lifts)).toBeGreaterThan(0.001);
    });
  }

  it("brings the late entrance in at its key and keeps the unsupported rig rigid", () => {
    expect(evaluate(input, at("shot-hand", 0.49)).members.cake!.shown).toBe(false);
    expect(evaluate(input, at("shot-hand", 0.5)).members.cake!.shown).toBe(true);
    expect(evaluate(input, 1).members.snake!.jointLocal).toBeUndefined();
    expect(evaluate(input, 0).members.ava!.jointLocal).toBeDefined();
  });
});
