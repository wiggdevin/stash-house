// Real Blender and real OpenUSD: a four-legged animal running along a path and a machine with two roots swinging come
// back from the package as the evaluator posed them, and a package whose legs are frozen (the same stage without the
// clip, so the animal only slides) is refused by the read-back.
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { exportStage, readBackUsdz, readbackQuery, resolveTools, verifyReadback, type ExportResult } from "../src/export/index.ts";
import { evaluate, jointWorldPositions, skeletonOf } from "../src/evaluate.ts";
import { dist, qaxis, sub } from "../src/math.ts";
import type { Quat, Vec3 } from "../src/types.ts";
import { build } from "./fixtures/build.ts";
import { editGlbJson, type Json } from "./fixtures/glb-writer.ts";
import { load, makeAnimalGlb, makeMachineGlb, stageOf, type SkClip } from "./fixtures/animal.ts";
import { lastCode, timeAtCode } from "./fixtures/samples.ts";

const I: Quat = [0, 0, 0, 1];

const KNOWN_BLENDER = ["/Applications/Blender.app/Contents/MacOS/Blender"];
const KNOWN_USDCHECKER = ["/usr/bin/usdchecker"];
const blenderPath = process.env.STASH_BLENDER_PATH ?? KNOWN_BLENDER.find(existsSync);
const usdcheckerPath = process.env.STASH_USDCHECKER_PATH ?? KNOWN_USDCHECKER.find(existsSync);
const tools = resolveTools({ blenderPath, usdcheckerPath });
if (!tools.blender) console.warn("SKIPPED skeleton clip export proof: Blender not found (set STASH_BLENDER_PATH)");

const ok = (r: ExportResult) => {
  if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${r.status}: ${r.message}`);
  expect(r.status).toBe(tools.usdchecker ? "ok" : "unvalidated");
  if (tools.usdchecker) expect(r.validation.state).toBe("passed");
  return r;
};

describe.skipIf(!tools.blender)("skeleton clip export proof (Blender)", () => {
  const animal = load(makeAnimalGlb()), machine = load(makeMachineGlb());
  const staged = stageOf({
    a: { model: animal, clip: "run", travel: [0.03, 0, 0.05], heightM: 0.05 },
    m: { model: machine, clip: "swing", at: [-0.04, 0, 0], heightM: 0.06 },
  }, 2);
  const { input, bytes } = staged;
  const run = (inp: typeof input) => exportStage(inp, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 });

  it("comes back ok, with every joint where the evaluator put it", async () => {
    const r = ok(await run(input));
    const q = readbackQuery(r.plan);
    const rb = await readBackUsdz(r.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    expect(verifyReadback(input, r.plan, q, rb.readback)).toEqual([]);
    // Read every joint again at more frames than the export's own read-back, and measure them against the evaluator.
    const mpu = rb.readback.meta.metersPerUnit;
    const frames = [0, 6, 9, 12, 15, 18, 24, 30, 36, 42, lastCode(r.plan)];
    const names: Record<string, string[]> = {};
    for (const id of ["a", "m"]) {
      const m = r.plan.data.members.find((x) => x.id === id)!;
      if (m.kind !== "model" || !m.joints) throw new Error(`${id} was exported without its skeleton`);
      expect(m.joints.names).toHaveLength(skeletonOf(input, id)!.joints.length);
      names[id] = m.joints.names;
    }
    const all = await readBackUsdz(r.usdz, { frames, shapeFrames: [], members: { [r.plan.keys.a!]: names.a!, [r.plan.keys.m!]: names.m! } }, { assetsTrusted: true, blenderPath });
    if (!all.ok) throw new Error(all.message);
    let err = 0, pawTravel = 0;
    // The exported names carry the member's number; their order is the skeleton's.
    const paw = skeletonOf(input, "a")!.joints.findIndex((j) => j.name === "front_l_paw");
    /** Where the paw is relative to the member: it moves only if the leg swings. */
    const pawOf = (k: number) => { const e = evaluate(input, timeAtCode(r.plan, k)).members.a!; return sub(jointWorldPositions(input, "a", e)[paw]!, e.world.positionM); };
    for (const id of ["a", "m"]) for (const k of frames) {
      const e = evaluate(input, timeAtCode(r.plan, k)).members[id]!, jw = jointWorldPositions(input, id, e);
      const got = all.readback.members[r.plan.keys[id]!]!.frames[String(k)]!.joints;
      names[id]!.forEach((n, j) => { err = Math.max(err, dist(got[n]!.slice(0, 3).map((x) => x * mpu) as unknown as Vec3, jw[j]!)); });
      if (id === "a") pawTravel = Math.max(pawTravel, dist(pawOf(k), pawOf(0)));
    }
    console.log(`skeleton clip export: evaluator vs USDZ ${(err * 1e6).toFixed(2)} um, a paw swings ${(pawTravel * 1000).toFixed(1)} mm about the body, ${(r.bytes / 1024).toFixed(1)} KB`);
    expect(err).toBeLessThan(1e-4);
    expect(pawTravel).toBeGreaterThan(5e-3);
  }, 600_000);

  it("refuses a package whose legs are frozen while the animal slides", async () => {
    const good = ok(await run(input));
    // The same stage without either clip: the members still travel, every joint holds its rest.
    const frozenScene = structuredClone(staged.scene);
    for (const t of Object.values(frozenScene.beats["shot-run"]!.tracks)) delete t.moves;
    const frozenInput = build({ scene: frozenScene, shots: staged.shots, assets: staged.assets, motion: staged.motion });
    const frozen = await run(frozenInput);
    if (frozen.status === "needs-blender" || frozen.status === "failed") throw new Error(`${frozen.status}: ${frozen.message}`);
    // Read the frozen package as if it were the good one.
    const q = readbackQuery(good.plan);
    const rb = await readBackUsdz(frozen.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    const problems = verifyReadback(input, good.plan, q, rb.readback).filter((p) => p !== "the package holds a different version of the stage");
    console.log(`frozen package: ${problems.length} problems, e.g. ${problems.slice(0, 3).join(" | ")}`);
    expect(problems.join(" | ")).toMatch(/a joint of a is turned \d+\.\d\d degrees from how the stage turns it/);
    expect(problems.join(" | ")).toMatch(/a joint of m is turned \d+\.\d\d degrees from how the stage turns it/);
  }, 600_000);

  it("refuses a frozen package of a long show whose only move is a short kick", async () => {
    // 15 s is 361 frames, more than the 240 the read-back once spread over; the leg swings out and back within frames 24 to 26.
    const T = 25 / 24;
    const kick: SkClip = { name: "kick", channels: [{ node: "front_l_top", path: "rotation", times: [0, T - 1 / 24, T, T + 1 / 24, 15], values: [...I, ...I, ...qaxis([1, 0, 0], (57 * Math.PI) / 180), ...I, ...I] }] };
    const kicker = load(makeAnimalGlb([kick]));
    const long = stageOf({ a: { model: kicker, clip: "kick", heightM: 0.05 } }, 15);
    const go = (inp: typeof long.input) => exportStage(inp, long.bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 });
    const good = ok(await go(long.input));
    const frozenScene = structuredClone(long.scene);
    delete frozenScene.beats["shot-run"]!.tracks.a!.moves;
    const frozen = await go(build({ scene: frozenScene, shots: long.shots, assets: long.assets, motion: long.motion }));
    if (frozen.status === "needs-blender" || frozen.status === "failed") throw new Error(`${frozen.status}: ${frozen.message}`);
    const q = readbackQuery(good.plan);
    expect(q.frames).toContain(25);
    const rb = await readBackUsdz(frozen.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    const problems = verifyReadback(long.input, good.plan, q, rb.readback).filter((p) => p !== "the package holds a different version of the stage");
    console.log(`frozen kick package: ${problems.length} problems, e.g. ${problems.slice(0, 2).join(" | ")}`);
    expect(problems.join(" | ")).toMatch(/a joint of a is turned 5\d\.\d\d degrees from how the stage turns it/);
  }, 900_000);

  it("refuses a frozen package whose flag misses a one-frame flip from 150 to 210 degrees", async () => {
    // Only the quaternion's w changes sign between the two turns; every frame is read, so frame 135 is too.
    const r150 = [...qaxis([1, 0, 0], (150 * Math.PI) / 180)], r210 = [...qaxis([1, 0, 0], (210 * Math.PI) / 180)];
    const flip: SkClip = { name: "flip", channels: [{ node: "flag", path: "rotation", interpolation: "STEP", times: [0, 135 / 24, 136 / 24, 15], values: [...r150, ...r210, ...r150, ...r150] }] };
    const flipper = load(editGlbJson(makeMachineGlb([flip]), (j) => { (j.nodes as Json[]).find((n) => n.name === "flag")!.rotation = r150; }));
    const long = stageOf({ m: { model: flipper, clip: "flip", heightM: 0.06 } }, 15);
    const go = (inp: typeof long.input) => exportStage(inp, long.bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 });
    const good = ok(await go(long.input));
    const frozenScene = structuredClone(long.scene);
    delete frozenScene.beats["shot-run"]!.tracks.m!.moves;
    const frozen = await go(build({ scene: frozenScene, shots: long.shots, assets: long.assets, motion: long.motion }));
    if (frozen.status === "needs-blender" || frozen.status === "failed") throw new Error(`${frozen.status}: ${frozen.message}`);
    const q = readbackQuery(good.plan);
    const rb = await readBackUsdz(frozen.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    const problems = verifyReadback(long.input, good.plan, q, rb.readback).filter((p) => p !== "the package holds a different version of the stage");
    console.log(`frozen flip package: ${problems.length} problems, e.g. ${problems.slice(0, 2).join(" | ")}`);
    expect(problems.join(" | ")).toMatch(/a joint of m is turned 60\.\d\d degrees from how the stage turns it/);
  }, 900_000);
});
