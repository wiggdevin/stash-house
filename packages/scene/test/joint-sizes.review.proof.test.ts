// Real Blender and real OpenUSD, review round 1: lamps whose sizes reach the package as the stage plays them when the
// armature is in centimetres (scaled 0.01, also turned 90 degrees as an up-axis conversion leaves it) or scaled 100;
// a bulb that vanishes under a pivot scaled 0.01; a stalk sized to nothing at a shape frame; a lone box that vanishes; a tiny joint turned at rest; and a root joint
// under a centimetre armature that shrinks to 2%. A package whose bulb holds a thin axis for fifteen frames is refused.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportStage, readBackUsdz, readbackQuery, resolveTools, verifyReadback, type ExportResult } from "../src/export/index.ts";
import { qaxis } from "../src/math.ts";
import { box, load, makeSkeletonGlb, stageOf, type SkClip, type SkJoint, type SkRest } from "./fixtures/animal.ts";
import { LAMP, makeLampGlb, SPREAD, SQUASH } from "./fixtures/lamp.ts";
import { FREEZE } from "./fixtures/freeze.ts";
import { makeFootBoxGlb, makeHighBoxGlb, makeStandingGlb } from "./fixtures/standing.ts";

const KNOWN_BLENDER = ["/Applications/Blender.app/Contents/MacOS/Blender"];
const KNOWN_USDCHECKER = ["/usr/bin/usdchecker"];
const blenderPath = process.env.STASH_BLENDER_PATH ?? KNOWN_BLENDER.find(existsSync);
const usdcheckerPath = process.env.STASH_USDCHECKER_PATH ?? KNOWN_USDCHECKER.find(existsSync);
const tools = resolveTools({ blenderPath, usdcheckerPath });
if (!tools.blender) console.warn("SKIPPED joint size review proof: Blender not found (set STASH_BLENDER_PATH)");

const ok = (r: ExportResult) => {
  if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${r.status}: ${r.message}`);
  expect(r.status).toBe(tools.usdchecker ? "ok" : "unvalidated");
  return r;
};
const exportOf = (bytes: Uint8Array, clip: string, durationS = 1) => {
  const s = stageOf({ a: { model: load(bytes), clip, heightM: 0.08 } }, durationS);
  return { s, run: () => exportStage(s.input, s.bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 300_000 }) };
};
/** Exports, reads every frame back and returns what the read-back finds wrong (nothing, for a true package). */
async function roundTrip(bytes: Uint8Array, clip: string, durationS = 1): Promise<string[]> {
  const { s, run } = exportOf(bytes, clip, durationS);
  const r = ok(await run()), q = readbackQuery(r.plan);
  expect(q.sized).toEqual([r.plan.keys.a]);
  const rb = await readBackUsdz(r.usdz, q, { assetsTrusted: true, blenderPath });
  if (!rb.ok) throw new Error(rb.message);
  return verifyReadback(s.input, r.plan, q, rb.readback);
}

describe.skipIf(!tools.blender)("joint size review proof (Blender)", () => {
  const cm: SkRest = { armature: { scale: 0.01 }, exactBind: true };
  it("4. a centimetre armature (0.01) squashes as the stage has it", async () => {
    expect(await roundTrip(makeLampGlb([SQUASH], cm), "squash")).toEqual([]);
  }, 900_000);
  it("4. a centimetre armature turned 90 degrees (an up-axis conversion) squashes as the stage has it", async () => {
    expect(await roundTrip(makeLampGlb([SQUASH], { armature: { scale: 0.01, rotation: qaxis([1, 0, 0], Math.PI / 2) }, exactBind: true }), "squash")).toEqual([]);
  }, 900_000);
  it("4. an armature scaled 100 squashes as the stage has it", async () => {
    expect(await roundTrip(makeLampGlb([SQUASH], { armature: { scale: 100 }, exactBind: true }), "squash")).toEqual([]);
  }, 900_000);
  it("1. a root joint under a centimetre armature that shrinks to 2% comes back at 2%", async () => {
    const DWINDLE: SkClip = { name: "dwindle", channels: [{ node: "base", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 0.02, 0.02, 0.02, 1, 1, 1] }] };
    expect(await roundTrip(makeLampGlb([DWINDLE], cm), "dwindle")).toEqual([]);
  }, 900_000);
  it("1. a bulb under a pivot scaled 0.01 that vanishes is kept at the floor on its own size: a speck, as the stage has it", async () => {
    const PIVOTED: SkJoint[] = LAMP.map((j) => (j.name === "bulb" ? { ...j, via: { name: "pivot", pos: [0, 0.7, 0] } } : j));
    const BLINK: SkClip = { name: "blink", channels: [{ node: "bulb", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 0, 0, 0, 1, 1, 1] }] };
    expect(await roundTrip(makeLampGlb([BLINK], { viaScale: { pivot: [0.01, 0.01, 0.01] }, exactBind: true }, PIVOTED), "blink")).toEqual([]);
  }, 900_000);
  it("1. a turned bulb under a pivot scaled 0.001 vanishes under an armature scaled 100 and comes back a speck on its own axes (kept matrices hold enough digits)", async () => {
    const PIVOTED: SkJoint[] = LAMP.map((j) => (j.name === "bulb" ? { ...j, via: { name: "pivot", pos: [0, 0.7, 0] } } : j));
    const BLINK: SkClip = { name: "blink", channels: [{ node: "bulb", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 0, 0, 0, 1, 1, 1] }] };
    const rest: SkRest = { armature: { scale: 100 }, viaScale: { pivot: [1e-3, 1e-3, 1e-3] }, rest: { bulb: { rotation: qaxis([0, 0, 1], Math.PI / 6) } }, exactBind: true };
    expect(await roundTrip(makeLampGlb([BLINK], rest, PIVOTED), "blink")).toEqual([]);
  }, 900_000);
  it("A. a squashing lamp whose bulb hangs under a pivot scaled 0.0001 (below the floor, position-only bind) comes back with the pivot's floor carried down", async () => {
    const PIVOTED: SkJoint[] = LAMP.map((j) => (j.name === "bulb" ? { ...j, via: { name: "pivot", pos: [0, 0.7, 0] } } : j));
    expect(await roundTrip(makeLampGlb([SQUASH], { viaScale: { pivot: [1e-4, 1e-4, 1e-4] } }, PIVOTED), "squash")).toEqual([]);
  }, 900_000);
  it("D. a whole figure that grows from nothing about its feet, and a box on its foot that dips just under the floor, come back as the stage has them", async () => {
    expect(await roundTrip(makeStandingGlb(), "pop")).toEqual([]);
    expect(await roundTrip(makeFootBoxGlb(), "dip")).toEqual([]);
    expect(await roundTrip(makeHighBoxGlb(), "dip")).toEqual([]);
  }, 900_000);
  it("5. a stalk sized to nothing at the middle shape frame, and a lone box that vanishes, come back shaped", async () => {
    const NAUGHT: SkClip = { name: "naught", channels: [{ node: "stalk", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 0, 0, 0, 1, 1, 1] }] };
    expect(await roundTrip(makeLampGlb([NAUGHT]), "naught")).toEqual([]);
    const SOLO: SkClip = { name: "solo", channels: [{ node: "solo", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 0, 0, 0, 1, 1, 1] }] };
    expect(await roundTrip(makeSkeletonGlb([{ name: "solo", parent: null, pos: [0, 0, 0] }], [box("solo", [-0.05, -0.2, -0.05], [0.05, 0.2, 0.05])], [SOLO], [0.6, 0.6, 0.6]), "solo")).toEqual([]);
  }, 900_000);
  it("8. a bulb at rest scale 1e-9, turned 30 degrees, keeps its axes under SPREAD", async () => {
    expect(await roundTrip(makeLampGlb([SPREAD], { rest: { bulb: { rotation: qaxis([0, 0, 1], Math.PI / 6), scale: [1e-9, 1e-9, 1e-9] } } }), "spread")).toEqual([]);
  }, 900_000);

  it("3. refuses a package whose bulb holds its thin axis (0.0005 growing to 0.0015) for fifteen frames", async () => {
    const PUFF: SkClip = { name: "puff", channels: [{ node: "bulb", path: "scale", times: [0, 0.5, 1], values: [1, 0.0005, 1, 1, 0.0015, 1, 1, 0.0005, 1] }] };
    const { s, run } = exportOf(makeLampGlb([PUFF]), "puff");
    const r = ok(await run()), q = readbackQuery(r.plan);
    const a = r.plan.data.members[0]!;
    if (a.kind !== "model" || !a.joints) throw new Error("the lamp was exported without its skeleton");
    const good = await readBackUsdz(r.usdz, q, { assetsTrusted: true, blenderPath });
    if (!good.ok) throw new Error(good.message);
    expect(verifyReadback(s.input, r.plan, q, good.readback)).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "joint-sizes-"));
    try {
      const src = join(dir, "good.usdz"), dst = join(dir, "frozen.usdz"), script = join(dir, "freeze.py");
      writeFileSync(src, r.usdz);
      writeFileSync(script, FREEZE);
      const p = spawnSync(blenderPath!, ["-b", "--factory-startup", "--python-exit-code", "1", "--python", script, "--", src, dst, a.joints.names[2]!, "5", "19"], { encoding: "utf8", timeout: 300_000 });
      if (p.status !== 0) throw new Error(`freeze failed: ${p.stderr.slice(-500)}`);
      const rb = await readBackUsdz(new Uint8Array(readFileSync(dst)), q, { assetsTrusted: true, blenderPath });
      if (!rb.ok) throw new Error(rb.message);
      const problems = verifyReadback(s.input, r.plan, q, rb.readback).filter((x) => x !== "the package holds a different version of the stage");
      console.log(`frozen thin axis: ${problems.join(" | ")}`);
      expect(problems.join(" | ")).toMatch(/a joint of a is \d+(\.\d+)?% off its own size/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 900_000);
});
