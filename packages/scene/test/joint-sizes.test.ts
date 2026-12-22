// A skeleton's own clip changes the size of its joints: a lamp whose bulb grows from nothing, whose stalk squashes
// evenly and unevenly, and whose side arm, turned under that stalk, is sheared as glTF composes it. Sizes keep the
// clip's timing, loop, hold its end and blend from the rest size at a move's edges, like turns and places.
import { describe, expect, it } from "vitest";
import { inspectGlb } from "../src/glb/index.ts";
import { planExport } from "../src/export/index.ts";
import { evaluate, jointWorldPositions, skeletonOf, timelineOf } from "../src/evaluate.ts";
import { jointMatrices } from "../src/rig.ts";
import { dist, dot, qaxis, smoothstep } from "../src/math.ts";
import type { Quat, Snapshot, Vec3 } from "../src/types.ts";
import { load, stageOf, type SkClip } from "./fixtures/animal.ts";
import { GROW, makeLampGlb, SPREAD, SQUASH } from "./fixtures/lamp.ts";

const I: Quat = [0, 0, 0, 1];
const at = (inp: Snapshot, sec: number) => timelineOf(inp).beats[0]!.startS + sec;
const ix = (inp: Snapshot, name: string) => skeletonOf(inp, "a")!.joints.findIndex((j) => j.name === name);
const posed = (inp: Snapshot, sec: number) => evaluate(inp, at(inp, sec)).members.a!;
/** Joint matrices in the file's own units, as glTF composes them: parent x T x R x S. */
const mats = (inp: Snapshot, sec: number) => jointMatrices(skeletonOf(inp, "a")!.joints, posed(inp, sec).jointLocal);
const sizeAt = (inp: Snapshot, sec: number, name: string) => posed(inp, sec).jointLocal?.[ix(inp, name)]?.size;
const col = (m: readonly number[], c: number): Vec3 => [m[4 * c]!, m[4 * c + 1]!, m[4 * c + 2]!];
const lampOn = (clip: SkClip, durationS = 2) => stageOf({ a: { model: load(makeLampGlb([clip])), clip: clip.name, heightM: 0.2 } }, durationS).input;

describe("joint sizes: intake", () => {
  it("plays every size clip of the lamp, each with the joints it sizes", () => {
    const r = inspectGlb(makeLampGlb([GROW, SQUASH, SPREAD]));
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.profile.clipIds).toEqual(["grow", "squash", "spread"]);
    const sized = (id: string) => r.motion.clips.find((c) => c.id === id)!.joints.filter((j) => j.scale).map((j) => j.joint);
    expect([sized("grow"), sized("squash"), sized("spread")]).toEqual([["bulb"], ["stalk"], ["stalk"]]);
    expect(r.motion.clips.find((c) => c.id === "squash")!.loops).toBe(true);
    expect(r.motion.clips.find((c) => c.id === "grow")!.loops).toBe(false);
  });

  it("refuses in plain words a size that mirrors a joint, at a key or between cubic keys", () => {
    const flip: SkClip = { name: "flip", channels: [{ node: "bulb", path: "scale", times: [0, 1], values: [1, 1, 1, -1, 1, 1] }] };
    // Keys at 1 and 0.1 with steep tangents: the curve dips below zero between them.
    const dip: SkClip = { name: "dip", channels: [{ node: "bulb", path: "scale", interpolation: "CUBICSPLINE", times: [0, 1], values: [0, 0, 0, 1, 1, 1, -6, -6, -6, 6, 6, 6, 0.1, 0.1, 0.1, 0, 0, 0] }] };
    // The same keys with an overshoot that stays above zero plays, past its keys.
    const swell: SkClip = { name: "swell", channels: [{ node: "bulb", path: "scale", interpolation: "CUBICSPLINE", times: [0, 1], values: [0, 0, 0, 1, 1, 1, 3, 3, 3, -3, -3, -3, 1, 1, 1, 0, 0, 0] }] };
    const r = inspectGlb(makeLampGlb([flip, dip, swell]));
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.profile.clipIds).toEqual(["swell"]);
    const why = Object.fromEntries((r.profile.refusedClips ?? []).map((c) => [c.id, c.reason]));
    expect(why.flip).toMatch(/negative size \(mirrors it\)/);
    expect(why.dip).toMatch(/negative size \(mirrors it\)/);
    const bulb = r.motion.clips[0]!.joints.find((j) => j.joint === "bulb")!.scale!;
    expect(Math.max(...bulb)).toBeCloseTo(1.75, 6); // 1 + 3/4 at the middle: the overshoot plays
  });
});

describe("joint sizes: evaluation", () => {
  it("grows the bulb from nothing on the clip's timing and holds its last size", () => {
    const inp = lampOn(GROW);
    expect(sizeAt(inp, 0.5, "bulb")).toEqual([0.75, 0.75, 0.75].map((x) => expect.closeTo(x, 9)));
    // The clip is over at 1 s: it holds 1.5, not the rest size.
    for (const sec of [1.2, 1.8]) expect(sizeAt(inp, sec, "bulb")).toEqual([1.5, 1.5, 1.5].map((x) => expect.closeTo(x, 9)));
    const m = mats(inp, 0.5)[ix(inp, "bulb")]!;
    expect(Math.hypot(...col(m, 0))).toBeCloseTo(0.75, 9);
  });

  it("blends a size from the rest size at a move's edges, as it blends a place", () => {
    const inp = lampOn(GROW), rest = skeletonOf(inp, "a")!.joints[ix(inp, "bulb")]!.scale;
    // No size at the very start: the joint is at rest.
    expect(sizeAt(inp, 0, "bulb") ?? [rest, rest, rest]).toEqual([rest, rest, rest]);
    // 0.05 s in, a third of the 0.15 s edge: rest blended toward the clip's 0.075.
    const w = smoothstep(0.05 / 0.15), want = rest + (0.075 - rest) * w;
    expect(sizeAt(inp, 0.05, "bulb")![0]).toBeCloseTo(want, 9);
    // And back to rest by the end of the move.
    const end = sizeAt(inp, 2, "bulb") ?? [rest, rest, rest];
    expect(end[0]).toBeCloseTo(rest, 9);
  });

  it("loops a size clip that ends as it starts, and children inherit the size", () => {
    const inp = lampOn(SQUASH, 3);
    // Within the file's float32 times and the clip's stored length: the same size every time round.
    const first = sizeAt(inp, 0.25, "stalk")![1];
    expect(first).toBeCloseTo(0.75, 5);
    expect(sizeAt(inp, 1.25, "stalk")![1]).toBeCloseTo(first, 5);
    expect(sizeAt(inp, 2.25, "stalk")![1]).toBeCloseTo(first, 5);
    // The bulb sits 0.5 above the stalk at rest: three quarters of that while the stalk is at 0.75.
    const k = ix(inp, "stalk"), b = ix(inp, "bulb");
    const rest = (() => { const e = posed(inp, 0); const p = jointWorldPositions(inp, "a", e); return dist(p[k]!, p[b]!); })();
    for (const sec of [0.25, 1.25]) {
      const p = jointWorldPositions(inp, "a", posed(inp, sec));
      expect(dist(p[k]!, p[b]!) / rest).toBeCloseTo(0.75, 5);
    }
    // The bulb's own matrix carries the stalk's size, though the clip never sizes the bulb.
    expect(Math.hypot(...col(mats(inp, 0.25)[b]!, 1))).toBeCloseTo(first, 9);
  });

  it("squashes unevenly and shears a turned child, as glTF composes it", () => {
    const inp = lampOn(SPREAD);
    expect(sizeAt(inp, 1.2, "stalk")).toEqual([1.4, 0.6, 1.4].map((x) => expect.closeTo(x, 6)));
    const side = mats(inp, 1.2)[ix(inp, "side")]!, x = col(side, 0), y = col(side, 1);
    // The arm's axes are no longer square: cos of the angle between them is (1.4^2 - 0.6^2) / (1.4^2 + 0.6^2) / ... .
    const cos = dot(x, y) / Math.hypot(...x) / Math.hypot(...y);
    const a = Math.SQRT1_2, wx: Vec3 = [1.4 * a, 0.6 * a, 0], wy: Vec3 = [-1.4 * a, 0.6 * a, 0];
    expect(cos).toBeCloseTo(dot(wx, wy) / Math.hypot(...wx) / Math.hypot(...wy), 6);
    expect(Math.abs(cos)).toBeGreaterThan(0.6);
  });
});

/** A small fixed generator, so a failure repeats. */
const random = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

describe("joint sizes: whatever intake plays, the snapshot takes", () => {
  it("for random size clips on the 1e-9 grid and around the 1e-4 threshold", () => {
    // Values that round to zero, onto the grid, just under and over 1e-4 from the rest size, tiny negatives.
    const edges = [0, 4e-10, 6e-10, 1e-9, 1.4e-9, 1 - 0.99e-4, 1 + 0.99e-4, 1 - 1.01e-4, 1 + 1.01e-4, 1 + 1e-4, 1e-3, 5e-4, 0.5, 2, -4e-10, -1e-9];
    let played = 0, refused = 0, sizedPlayed = 0;
    for (let seed = 1; seed <= 160; seed++) {
      const r = random(seed), pick = () => (r() < 0.8 ? edges[Math.floor(r() * edges.length)]! : 0.1 + 2 * r());
      const kind = (["LINEAR", "STEP", "CUBICSPLINE"] as const)[Math.floor(r() * 3)]!;
      const keys = [0, 0.5, 1].map(() => [pick(), pick(), pick()]);
      const tan = () => [0, 0, 0].map(() => (r() < 0.5 ? 0 : (r() - 0.5) * 1e-3));
      const values = kind === "CUBICSPLINE" ? keys.flatMap((k) => [...tan(), ...k, ...tan()]) : keys.flat();
      const node = r() < 0.5 ? "bulb" : "stalk";
      const turn = r() < 0.5 ? [{ node: "side", path: "rotation" as const, times: [0, 1], values: [...I, ...qaxis([0, 0, 1], 0.3)] }] : [];
      const clip: SkClip = { name: "c", channels: [{ node, path: "scale", interpolation: kind, times: [0, 0.5, 1], values }, ...turn] };
      const res = inspectGlb(makeLampGlb([clip]));
      if (!res.ok || !res.profile.clipIds.includes("c")) { refused++; continue; }
      played++;
      if (res.motion.clips[0]!.joints.some((j) => j.scale)) sizedPlayed++;
      const model = { bytes: makeLampGlb([clip]), profile: res.profile, motion: res.motion };
      let inp: Snapshot | undefined;
      expect(() => { inp = stageOf({ a: { model, clip: "c", heightM: 0.2 } }, 2).input; }, `seed ${seed}`).not.toThrow();
      for (const sec of [0, 0.3, 0.7, 1.5]) expect(() => mats(inp!, sec), `seed ${seed}`).not.toThrow();
    }
    expect(played).toBeGreaterThan(40);
    expect(sizedPlayed).toBeGreaterThan(20);
    expect(refused).toBeGreaterThan(10);
  }, 60_000);
});

describe("joint sizes: keeping a shrunk joint at the floor still refuses what it would move", () => {
  const plan = (clip: SkClip) => { const s = stageOf({ a: { model: load(makeLampGlb([clip])), clip: clip.name, heightM: 0.2 } }, 2); return planExport(s.input, s.bytes); };
  const why = (r: ReturnType<typeof plan>) => (r.ok ? "planned" : r.message);

  it("plans a bulb grown from nothing: kept at the floor it moves next to nothing", () => {
    expect(why(plan(GROW))).toBe("planned");
  });

  it("refuses a stalk shrunk to almost nothing while its bulb is grown back to full size through it", () => {
    const hide: SkClip = { name: "hide", channels: [
      { node: "stalk", path: "scale", times: [0, 1], values: [1, 1, 1, 1e-4, 1e-4, 1e-4] },
      { node: "bulb", path: "scale", times: [0, 1], values: [1, 1, 1, 1e4, 1e4, 1e4] },
    ] };
    expect(why(plan(hide))).toMatch(/visible part on a joint scaled to almost nothing/);
  });

  it("refuses a joint shrunk to almost nothing under a joint grown far past its size", () => {
    const tower: SkClip = { name: "tower", channels: [
      { node: "base", path: "scale", times: [0, 1], values: [1, 1, 1, 400, 400, 400] },
      { node: "stalk", path: "scale", times: [0, 1], values: [1, 1, 1, 1e-6, 1e-6, 1e-6] },
    ] };
    expect(why(plan(tower))).toMatch(/visible part on a joint scaled to almost nothing/);
  });
});
