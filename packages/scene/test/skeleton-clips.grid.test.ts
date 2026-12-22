// Whatever intake accepts for a skeleton, the stored form accepts too: intake judges a clip (still, loops) and a bind
// matrix on the numbers the snapshot stores (the 1e-9 grid), not on the raw floats it read. Generated cases sit right
// at each threshold, where a raw and a rounded judgement can disagree, and joints scaled down to where their size or
// bind matrix rounds away.
import { describe, expect, it } from "vitest";
import { checkMotion, checkProfile } from "../src/assets.ts";
import { inspectGlb } from "../src/glb/index.ts";
import { qaxis } from "../src/math.ts";
import { detectRig } from "../src/rig.ts";
import type { Quat, Vec3 } from "../src/types.ts";
import { box, makeSkeletonGlb, stageOf, type SkClip, type SkJoint } from "./fixtures/animal.ts";
import { editGlbJson, invTranslateScale, withInverseBind, type Json } from "./fixtures/glb-writer.ts";

/** A small seeded generator, so a failure names a case that can be run again. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const f32 = (x: number) => Math.fround(x);

type Case = { seed: number; kind: string; bytes: Uint8Array };

function makeCase(seed: number): Case {
  const r = rng(seed);
  const H = f32(0.3 + 2.7 * r());
  const P: Vec3 = [f32(0.1), f32(H * 0.6), f32(0)];
  const joints: SkJoint[] = [
    { name: "root", parent: null, pos: [0, 0, 0] },
    { name: "body", parent: "root", pos: [0, f32(H * 0.5), 0] },
    { name: "part", parent: "body", pos: P },
    { name: "other", parent: "body", pos: [f32(-0.1), f32(H * 0.6), 0] },
  ];
  const boxes = [box("body", [-0.2, 0, -0.2], [0.2, H, 0.2]), box("part", [0.05, H * 0.55, -0.05], [0.15, H * 0.65, 0.05]), box("other", [-0.15, H * 0.55, -0.05], [-0.05, H * 0.65, 0.05])];
  const kinds = ["loop-edge", "still-edge", "slide-edge", "tiny-scale"] as const;
  const kind = kinds[seed % kinds.length]!;
  const edge = (r() * 2 - 1) * 4e-7; // a few float32 steps either side of the threshold
  let clip: SkClip;
  if (kind === "loop-edge") {
    // The part rises by 1% of the height (the loop tolerance) over the clip, give or take float noise.
    const d = 0.01 * H * (1 + edge);
    clip = { name: "rise", channels: [
      { node: "part", path: "translation", times: [0, 0.5, 1], values: [...P, P[0], P[1] + 0.2 * H, P[2], P[0], P[1] + d, P[2]] },
    ] };
  } else if (kind === "still-edge") {
    // A turn right at the stillness tolerance (1e-6 rad).
    const a = 1e-6 * (1 + edge * 1e3);
    clip = { name: "nudge", channels: [{ node: "part", path: "rotation", times: [0, 1], values: [0, 0, 0, 1, ...qaxis([1, 0, 0], a)] }] };
  } else if (kind === "tiny-scale") {
    // The part is scaled to between 1e-10 and 1e-8 at rest, with the bind matrix that matches, and the other joint
    // turns: stored on the 1e-9 grid, the smallest scales round to zero.
    const sc = 10 ** (-10 + 2 * r());
    const turn: SkClip = { name: "turn", channels: [{ node: "other", path: "rotation", times: [0, 1], values: [0, 0, 0, 1, ...qaxis([1, 0, 0], 0.3)] }] };
    const raw = makeSkeletonGlb(joints, boxes, [turn], [0.4, 0.5, 0.6]);
    const sized = editGlbJson(raw, (j) => { for (const n of j.nodes as Json[]) if (n.name === "part") n.scale = [sc, sc, sc]; });
    return { seed, kind, bytes: withInverseBind(sized, 2, invTranslateScale(P, sc)) };
  } else {
    // A rise of the part at the stillness tolerance (1e-6 of the height).
    const d = 1e-6 * H * (1 + edge * 1e3);
    clip = { name: "inch", channels: [{ node: "part", path: "translation", times: [0, 1], values: [...P, P[0], P[1] + d, P[2]] }] };
  }
  return { seed, kind, bytes: makeSkeletonGlb(joints, boxes, [clip], [0.4, 0.5, 0.6]) };
}

describe("intake and the stored form agree on skeleton clips", () => {
  it("accepts in the snapshot every generated skeleton clip that intake accepts", () => {
    const bad: string[] = [];
    let played = 0, tinyPlayed = 0, tinyRefused = 0;
    for (let seed = 1; seed <= 600; seed++) {
      const c = makeCase(seed);
      const r = inspectGlb(c.bytes);
      if (!r.ok) continue;
      const p = checkProfile(r.profile.digest, r.profile);
      if (!p.ok) { bad.push(`${c.kind} #${seed}: profile ${p.errors.join("; ")}`); continue; }
      const m = checkMotion(r.profile.digest, r.motion, p.value);
      if (!m.ok) { bad.push(`${c.kind} #${seed}: motion ${m.errors.join("; ")}`); continue; }
      if (c.kind === "tiny-scale" && !r.profile.clipIds.length) tinyRefused++;
      if (!r.profile.clipIds.length) continue;
      played++;
      if (c.kind === "tiny-scale") tinyPlayed++;
      try { stageOf({ a: { model: { bytes: c.bytes, profile: r.profile, motion: r.motion }, clip: r.profile.clipIds[0]! } }); } catch (e) { bad.push(`${c.kind} #${seed}: snapshot ${(e as Error).message}`); }
    }
    expect(bad.slice(0, 5)).toEqual([]);
    expect(played).toBeGreaterThan(100);
    expect(tinyPlayed).toBeGreaterThan(20);
    expect(tinyRefused).toBeGreaterThan(20);
  });

  it("keeps no skeleton whose bind matrix stops inverting once stored, and says so first", () => {
    // Invertible as read (the determinant is 4e-10), singular once stored on the 1e-9 grid.
    const ib = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 4e-10, 0, 0, 0, 0, 1];
    const rig = detectRig({ joints: [{ name: "root", parent: null, translation: [0, 0, 0], rotation: [0, 0, 0, 1] as Quat, scale: [1, 1, 1], inverseBind: ib }] }, { modelToMember: { positionM: [0, 0, 0], rotation: [0, 0, 0, 1] }, nativeHeight: 1 });
    expect(rig.status).toBe("detected");
    if (rig.status !== "detected") return;
    expect(rig.reasons[0]).toBe('joint "root" has a bind matrix that no longer inverts once stored');
    expect(rig.skeleton).toBeUndefined();
  });
});
