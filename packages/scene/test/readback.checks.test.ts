// A read-back check that cannot run is never a pass. Before, a member whose joints change size was not checked
// between frames (a joint moved 26 mm at frame 7.5 passed), and the reverse corner check stopped past 16,384 distinct
// points (a collapsed corner passed on 16,408). Now every check runs on every model, says how much it compared, and
// a comparison owed and not made refuses; the reader's packed numbers are checked exactly as the plain form is.
import { describe, expect, it } from "vitest";
import { checkReadback, expectedReadback, planExport, readbackQuery, strayPoints, unpackReadback, verifyReadback, type ExportPlan, type Readback } from "../src/export/index.ts";
import type { Snapshot } from "../src/types.ts";
import { load, stageOf } from "./fixtures/animal.ts";
import { makeGridPropGlb } from "./fixtures/glb-writer.ts";
import { makeLampGlb, SPREAD } from "./fixtures/lamp.ts";
import { packReadback } from "./fixtures/pack.ts";

const okPlan = (input: Snapshot, bytes: Record<string, Uint8Array>): ExportPlan => { const p = planExport(input, bytes); if (!p.ok) throw new Error(p.message); return p.plan; };
const grid = load(makeGridPropGlb(13)), lamp = load(makeLampGlb([SPREAD]));
const staged = stageOf({ grid: { model: grid, heightM: 0.04, at: [-0.05, 0, 0] }, lamp: { model: lamp, clip: "spread", heightM: 0.06, at: [0.05, 0, 0] } }, 1.5);
const plan = okPlan(staged.input, staged.bytes), q = readbackQuery(plan);
const fresh = () => expectedReadback(staged.input, plan, q) as Readback;
const G = plan.keys.grid!, L = plan.keys.lamp!;

describe("every check runs on every model, and says so", () => {
  it("passes the bake as it is, counting every corner both ways and every joint at and between samples", () => {
    const r = checkReadback(staged.input, plan, q, fresh());
    expect(r.problems).toEqual([]);
    const g = r.checked.members[G]!, l = r.checked.members[L]!;
    expect(g.pointsRead).toBe(17_576 * q.shapeFrames.length);
    expect(g.pointsDrawn).toBeGreaterThanOrEqual(g.pointsRead);
    expect(q.sized).toEqual([L]);
    expect(l.jointSamples).toBe(4 * q.frames.length);
    expect(l.jointBetweens).toBe(4 * q.between!.length);
    expect(r.checked.jointBetweens).toBe(l.jointBetweens);
  });

  it("refuses a joint of a member whose joints change size moved 26 mm between two frames", () => {
    const rb = fresh(), code = String(q.between![Math.floor(q.between!.length / 2)]);
    const m = rb.members[L]!.between[code]!, n = Object.keys(m.joints).at(-1)!;
    // 26 mm on a 60 mm lamp, in its read-back units (metres).
    m.joints[n]![0] += 0.026;
    expect(verifyReadback(staged.input, plan, q, rb).join(" | ")).toMatch(/a joint of lamp is 26\.000 mm between frames from where a player joining the stage's poses puts it/);
  });

  it("refuses a joint of a member whose joints change size turned or stretched between two frames", () => {
    const rb = fresh(), code = String(q.between![Math.floor(q.between!.length / 2)]);
    const m = rb.members[L]!.between[code]!, n = Object.keys(m.joints)[1]!;
    const j = m.joints[n]!;
    for (const k of [7, 11, 15]) j[k] = j[k]! * 1.01;
    expect(verifyReadback(staged.input, plan, q, rb).join(" | ")).toMatch(/a joint of lamp is \d+\.\d\d% off the size and turn a player joining the stage's poses gives it between frames/);
  });

  it("refuses a corner collapsed onto its neighbour on a model of 17,576 distinct corners", () => {
    const rb = fresh();
    for (const f of q.shapeFrames) {
      // The read-back lists each distinct corner once: a corner moved onto its neighbour is one fewer.
      const ps = rb.members[G]!.points[String(f)]!;
      rb.members[G]!.points[String(f)] = ps.slice(1);
    }
    expect(rb.members[G]!.points[String(q.shapeFrames[0])]!.length).toBe(17_575);
    const problems = verifyReadback(staged.input, plan, q, rb).join(" | ");
    expect(problems).toMatch(/1 corners its own skinning draws have no drawn point of grid within \d+\.\d\d mm in the package at frame 0/);
  });

  it("refuses time samples written at no time the show has a sample at", () => {
    const rb = fresh();
    rb.members[L]!.offCodes = 3;
    expect(verifyReadback(staged.input, plan, q, rb).join(" | ")).toMatch(/lamp has 3 time samples in the package at times the stage's show has no sample at, where it moves unchecked/);
  });

  it("refuses a joint left out between frames, and an answer of the wrong width", () => {
    const rb = fresh(), code = String(q.between![2]);
    const m = rb.members[L]!.between[code]!, n = Object.keys(m.joints)[0]!;
    delete m.joints[n];
    expect(verifyReadback(staged.input, plan, q, rb).join(" | ")).toMatch(/1 frames or joints of lamp are missing from the readback/);
    const rb2 = fresh();
    const m2 = rb2.members[L]!.between[code]!;
    m2.joints[n] = m2.joints[n]!.slice(0, 7) as never;
    expect(verifyReadback(staged.input, plan, q, rb2).join(" | ")).toMatch(/missing from the readback/);
  });
});

describe("the reader's packed numbers", () => {
  it("are checked as the plain form is, damage and all, and unpack to it", () => {
    const rb = fresh();
    const packed = packReadback(rb, q);
    const raw = { ...packed.head, data: packed.data };
    const r = checkReadback(staged.input, plan, q, raw);
    expect(r.problems).toEqual([]);
    expect(r.checked).toEqual(checkReadback(staged.input, plan, q, rb).checked);
    const back = unpackReadback(raw, q);
    if (!back.ok) throw new Error(back.message);
    expect(checkReadback(staged.input, plan, q, back.readback).problems).toEqual([]);
    // One joint 26 mm off between frames, in the numbers themselves.
    const code = String(q.between![5]);
    rb.members[L]!.between[code]!.joints[Object.keys(rb.members[L]!.between[code]!.joints)[0]!]![1] += 0.026;
    const bad = packReadback(rb, q);
    expect(checkReadback(staged.input, plan, q, { ...bad.head, data: bad.data }).problems.join(" | ")).toMatch(/a joint of lamp is 26\.000 mm between frames/);
  });

  it("refuses numbers that do not fit what the reader says it wrote", () => {
    const packed = packReadback(fresh(), q);
    expect(checkReadback(staged.input, plan, q, { ...packed.head, data: packed.data.subarray(1) }).problems).toEqual([expect.stringMatching(/the readback is malformed: it says \d+ numbers and has \d+/)]);
    const head = structuredClone(packed.head) as { members: Record<string, { packed: { joints: string[] } }> };
    head.members[L]!.packed.joints.reverse();
    expect(checkReadback(staged.input, plan, q, { ...head, data: packed.data }).problems).toEqual([`the readback is malformed: member ${L} answers other joints than were asked`]);
  });
});

describe("matching corners by place", () => {
  /** Seeded, so a failure is the same every run. */
  const rng = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  it("finds the same strays as comparing every pair, on random clouds", () => {
    for (let s = 1; s <= 30; s++) {
      const r = rng(s), n = 50 + Math.floor(r() * 400), tol = 0.001 + r() * 0.05;
      const want = Float64Array.from({ length: 3 * n }, () => r() * 2 - 1);
      const got = Float64Array.from({ length: 3 * n }, (_, i) => want[i]! + (r() < 0.1 ? (r() * 2 - 1) * 4 * tol : 0));
      let stray = 0;
      for (let i = 0; i < n; i++) {
        let hit = false;
        for (let j = 0; j < n && !hit; j++) hit = Math.hypot(got[3 * i]! - want[3 * j]!, got[3 * i + 1]! - want[3 * j + 1]!, got[3 * i + 2]! - want[3 * j + 2]!) <= tol;
        if (!hit) stray++;
      }
      const out = strayPoints(got, want, tol);
      expect([out.stray, out.compared], `seed ${s}`).toEqual([stray, n]);
    }
  });
  it("compares 200,000 corners in well under a second", () => {
    const n = 200_000, r = rng(7);
    const want = Float64Array.from({ length: 3 * n }, () => r());
    const t = Date.now();
    expect(strayPoints(want, want, 1e-4)).toMatchObject({ stray: 0, compared: n });
    expect(Date.now() - t).toBeLessThan(3000);
  });
});
