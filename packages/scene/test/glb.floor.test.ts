// scaleFloor against brute force: random skeletons with shrunk joints, nodes between joints (scales, matrices, shear)
// and joints that turn and travel. The displacement is worked out here by plain matrix products.
import { describe, expect, it } from "vitest";
import { scaleFloor } from "../src/glb/index.ts";
import { dist, mfromTRS, minvert, mmul, mpoint, M_IDENTITY, qnorm, type Mat4 } from "../src/math.ts";
import type { Quat, Vec3 } from "../src/types.ts";
import { GlbBuilder, type Json } from "./fixtures/glb-writer.ts";

const MIN = 5e-4;
/** A small fixed generator, so a failure repeats. */
const random = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

type Node = { joint: number | null; parent: number; t: Vec3; q: Quat; s: Vec3; shear: number; matrix: boolean };
const localOf = (n: Node, t = n.t, q = n.q): Mat4 => mmul(mfromTRS(t, q, n.s), [1, 0, 0, 0, n.shear, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function trial(seed: number, sized = false) {
  const r = random(seed), v = (k: number): Vec3 => [(r() - 0.5) * k, (r() - 0.5) * k, (r() - 0.5) * k];
  const turn = (): Quat => qnorm([r() - 0.5, r() - 0.5, r() - 0.5, r() - 0.5]);
  const small = () => 10 ** (-3.4 - 3 * r());
  const nodes: Node[] = [];
  let joints = 0;
  // Node 0 is a joint and so is the last, so every node between is inside the skeleton.
  const count = 3 + Math.floor(r() * 5);
  for (let i = 0; i < count; i++) {
    const joint = i === 0 || i === count - 1 || r() < 0.6, matrix = !joint && r() < 0.6, k = i > 0 && r() < 0.45 ? small() : r() < 0.4 ? 1 / small() : 1;
    nodes.push({ joint: joint ? joints++ : null, parent: i === 0 ? -1 : r() < 0.8 ? i - 1 : Math.floor(r() * i), t: v(2), q: turn(), s: joint || r() < 0.5 ? [k, k, k] : [k, k * (0.5 + r()), k], shear: matrix && r() < 0.5 ? r() - 0.5 : 0, matrix });
  }
  const last = nodes.at(-1)!;
  last.parent = nodes.length - 2;
  const jn = nodes.filter((n) => n.joint !== null);
  // Inverse binds: some undo the joint's scale, some do not.
  const rest: Mat4[] = [];
  nodes.forEach((n) => rest.push(n.parent < 0 ? localOf(n) : mmul(rest[n.parent]!, localOf(n))));
  const ibm = jn.map((n) => mfromTRS(v(1), turn(), Array(3).fill(r() < 0.5 ? 1 : 10 ** (4 * r())) as unknown as Vec3));
  const pts = [v(1), v(1), v(1)], w = pts.map(() => { const a = r(); return [a, 1 - a]; }), ji = pts.map(() => [Math.floor(r() * jn.length), jn.length - 1]);
  // A joint drawn twice is weighted once, in full: the same skinning, as glTF allows it.
  ji.forEach((a, k) => { if (a[0] === a[1]) w[k] = [1, 0]; });
  const travel = jn.map(() => (r() < 0.5 ? r() : 0));
  // With `sized`, half the joints have a clip that changes their size: from `least` to `most` along each axis, their
  // rest size between. Drawn from a second generator, so the unsized trials stay as they were.
  const r2 = random(seed * 7919 + 1);
  const sizes = jn.map((n) => {
    if (!sized || r2() < 0.5) return null;
    const k = n.s[0], least = r2() < 0.5 ? k * small() * r2() : k * (0.2 + 0.8 * r2());
    return { least, most: k * (1 + 2 * r2()) };
  });
  // Sizes are the joint's own here; a clip's sizes reach scaleFloor folded, times the even scale of the nodes between
  // the joint and its parent joint (intake refuses a size under a node that stretches unevenly, so those get none).
  const fold = jn.map((n) => {
    let f = 1;
    for (let p = n.parent; p >= 0 && nodes[p]!.joint === null; p = nodes[p]!.parent) {
      const b = nodes[p]!;
      if (b.shear !== 0 || b.s[1] !== b.s[0] || b.s[2] !== b.s[0]) return null;
      f *= b.s[0];
    }
    return f;
  });
  jn.forEach((_, j) => { if (fold[j] === null) sizes[j] = null; });
  const folded = sizes.map((z, j) => (z ? { least: z.least * fold[j]!, most: z.most * fold[j]! } : null));

  const g = new GlbBuilder();
  const idx = nodes.map((n, i) => g.node({ name: `n${i}`, ...(n.matrix ? { matrix: localOf(n) } : { translation: n.t, rotation: n.q, scale: n.s }) }, n.parent < 0));
  nodes.forEach((_, i) => { const kids = idx.filter((__, k) => nodes[k]!.parent === i); if (kids.length) ((g.json.nodes as Json[])[i]!).children = kids; });
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(new Float32Array(pts.flat()), "VEC3"), JOINTS_0: g.accessor(new Uint8Array(ji.flatMap((a) => [...a, 0, 0])), "VEC4"), WEIGHTS_0: g.accessor(new Float32Array(w.flatMap((a) => [...a, 0, 0])), "VEC4") }, indices: g.accessor(new Uint16Array([0, 1, 2]), "SCALAR") }] });
  g.json.skins = [{ joints: idx.filter((_, i) => nodes[i]!.joint !== null), inverseBindMatrices: g.accessor(new Float32Array(ibm.flat()), "MAT4") }];
  g.node({ name: "Body", mesh, skin: 0 }, true);
  const floor = scaleFloor(g.build(), MIN, travel, {}, sized ? folded : undefined);

  // The most any corner moves over random poses: joints turn freely and travel as far as they may.
  let worst = 0;
  // A node with no joint at or below it is no part of the skeleton.
  const holds = (i: number): boolean => nodes[i]!.joint !== null || nodes.some((n, k) => n.parent === i && holds(k));
  const sizeOf = (i: number) => (nodes[i]!.joint === null ? null : sizes[nodes[i]!.joint!]!);
  const isTiny = (i: number) => { if (!holds(i)) return false; const z = sizeOf(i); if (z) return z.least < MIN; const m = localOf(nodes[i]!); return Math.min(Math.hypot(m[0]!, m[1]!, m[2]!), Math.hypot(m[4]!, m[5]!, m[6]!), Math.hypot(m[8]!, m[9]!, m[10]!)) < MIN; };
  const grow = nodes.map((_, i) => { const m = localOf(nodes[i]!), c = [0, 4, 8].map((o) => Math.hypot(m[o]!, m[o + 1]!, m[o + 2]!)); return (isTiny(i) ? c.map((x) => Math.max(x, MIN) / x) : [1, 1, 1]) as unknown as Vec3; });
  for (let pose = 0; pose < 40; pose++) {
    const a: Mat4[] = [], b: Mat4[] = [];
    nodes.forEach((n, i) => {
      let m = localOf(n), kept: Mat4 | null = null;
      if (n.joint !== null) {
        // A joint travels in the units of the joint above it: bring that down through the nodes between.
        let through: Mat4 = [...M_IDENTITY];
        for (let p = n.parent; p >= 0 && nodes[p]!.joint === null; p = nodes[p]!.parent) through = mmul(localOf(nodes[p]!), through);
        const d = v(1), l = Math.hypot(...d) || 1, by = travel[n.joint]!, back = travel[n.joint]! > 0 ? minvert(through.map((x) => x * 1e4).map((x, k) => (k === 15 ? 1 : x))) : null;
        const t = back ? mpoint(back.map((x, k) => (k < 12 ? x * 1e4 : 0)), d.map((x) => (x / l) * by) as unknown as Vec3) : ([0, 0, 0] as Vec3);
        const tt: Vec3 = [n.t[0] + t[0], n.t[1] + t[1], n.t[2] + t[2]], q = turn(), z = sizeOf(i);
        m = localOf(n, tt, q);
        if (z) {
          // A size along each axis anywhere in its range, often at either end; kept, each is at least the floor.
          const pick = () => { const u = r2(); return u < 0.4 ? z.least : u < 0.7 ? z.most : z.least + (z.most - z.least) * r2(); };
          const sz: Vec3 = [pick(), pick(), pick()];
          m = mfromTRS(tt, q, sz);
          kept = mfromTRS(tt, q, sz.map((x) => Math.max(x, MIN)) as unknown as Vec3);
        }
      }
      a.push(n.parent < 0 ? m : mmul(a[n.parent]!, m));
      const mk = kept ?? mmul(m, mfromTRS([0, 0, 0], [0, 0, 0, 1], grow[i]!));
      b.push(n.parent < 0 ? mk : mmul(b[n.parent]!, mk));
    });
    const jw = (ms: Mat4[]) => ms.filter((_, i) => nodes[i]!.joint !== null);
    const at = (ms: Mat4[], k: number): Vec3 => { const p = ji[k]!.map((j) => mpoint(mmul(jw(ms)[j]!, ibm[j]!), pts[k]!)); return [0, 1, 2].map((c) => p[0]![c]! * w[k]![0]! + p[1]![c]! * w[k]![1]!) as unknown as Vec3; };
    for (let k = 0; k < 3; k++) worst = Math.max(worst, dist(at(a, k), at(b, k)));
  }
  return { floor, worst, tiny: nodes.some((_, i) => isTiny(i)), restTiny: nodes.some((_, i) => !sizeOf(i) && isTiny(i)) };
}

describe("how far keeping shrunk joints at the least scale can move what is drawn", () => {
  it("is never less than what random poses of random skeletons move", () => {
    let tried = 0, tight = 0;
    for (let seed = 1; seed <= 600; seed++) {
      const { floor, worst, tiny } = trial(seed);
      if (!floor) continue; // refused as a file (nothing with an area is drawn)
      expect(floor.nodes.length > 0, `seed ${seed}`).toBe(tiny);
      expect(floor.reach, `seed ${seed}`).toBeGreaterThanOrEqual(worst * (1 - 1e-5) - 1e-12);
      if (tiny) { tried++; if (worst > 0.3 * floor.reach) tight++; }
    }
    expect(tried).toBeGreaterThan(200);
    expect(tight).toBeGreaterThan(20); // not idle: many real displacements come near the bound
  }, 30_000);

  it("is never less than what keeping random sizes of joints a clip scales at the floor moves", () => {
    let tried = 0, tight = 0, sizedOnly = 0;
    for (let seed = 1; seed <= 600; seed++) {
      const { floor, worst, tiny, restTiny } = trial(seed, true);
      if (!floor) continue;
      expect(floor.nodes.length > 0, `seed ${seed}`).toBe(tiny);
      expect(floor.reach, `seed ${seed}`).toBeGreaterThanOrEqual(worst * (1 - 1e-5) - 1e-12);
      if (tiny) { tried++; if (worst > 0.1 * floor.reach) tight++; if (!restTiny) sizedOnly++; }
    }
    expect(tried).toBeGreaterThan(150);
    expect(sizedOnly).toBeGreaterThan(50);
    expect(tight).toBeGreaterThan(20);
  }, 60_000);
});
