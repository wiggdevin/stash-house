// Real Blender and real OpenUSD: the read-back checks every model it is given, and says what it compared. A grid of
// 17,576 distinct corners (past the 16,384 the reverse check used to stop at) with one corner collapsed onto its
// neighbour is refused; a lamp whose joints change size, nudged between two frames, is refused (sized members were not
// checked between frames); and the good package's counts show both checks ran, on every point and every joint.
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkReadback, exportStage, readBackUsdz, readbackQuery, resolveTools, type ExportResult, type ReadbackQuery } from "../src/export/index.ts";
import { qaxis } from "../src/math.ts";
import type { Quat } from "../src/types.ts";
import { load, makeSkeletonGlb, stageOf, box, type SkClip, type SkJoint } from "./fixtures/animal.ts";
import { makeGridPropGlb } from "./fixtures/glb-writer.ts";
import { makeLampGlb, SPREAD } from "./fixtures/lamp.ts";
import { build } from "./fixtures/build.ts";

const KNOWN_BLENDER = ["/Applications/Blender.app/Contents/MacOS/Blender"];
const blenderPath = process.env.STASH_BLENDER_PATH ?? KNOWN_BLENDER.find(existsSync);
const tools = resolveTools({ blenderPath });
if (!tools.blender) console.warn("SKIPPED read-back checks proof: Blender not found (set STASH_BLENDER_PATH)");
const DAMAGE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "damage_usd.py");
const I: Quat = [0, 0, 0, 1];

describe.skipIf(!tools.blender)("read-back checks proof: every point and every joint between frames (Blender)", () => {
  const root = mkdtempSync(join(tmpdir(), "stash-scene-checks-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const grid = load(makeGridPropGlb(13)), lamp = load(makeLampGlb([SPREAD]));
  const staged = stageOf({ grid: { model: grid, heightM: 0.04, at: [-0.05, 0, 0] }, lamp: { model: lamp, clip: "spread", heightM: 0.06, at: [0.05, 0, 0] } }, 1.5);
  let good: Extract<ExportResult, { usdz: Uint8Array }>;
  let q: ReadbackQuery;
  beforeAll(async () => {
    const r = await exportStage(staged.input, staged.bytes, { assetsTrusted: true, blenderPath, timeoutMs: 300_000 });
    if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${r.status}: ${r.message}`);
    good = r;
    q = readbackQuery(r.plan);
  }, 400_000);

  const damaged = async (kind: string, member: string): Promise<string> => {
    const from = join(root, "good.usdz"), to = join(root, `${kind}.usdz`);
    writeFileSync(from, good.usdz);
    // Not waited for in step: a slow machine keeps the test worker answering while Blender runs.
    await promisify(execFile)(blenderPath!, ["-b", "--factory-startup", "--python-exit-code", "1", "--python", DAMAGE, "--", from, to, kind, good.plan.keys[member]!], { timeout: 120_000 });
    const rb = await readBackUsdz(new Uint8Array(readFileSync(to)), q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    return checkReadback(staged.input, good.plan, q, rb.readback).problems.join("\n");
  };

  it("passes the good package, and says it compared every corner both ways and every joint at and between samples", () => {
    const g = good.checked.members[good.plan.keys.grid!]!, l = good.checked.members[good.plan.keys.lamp!]!;
    console.log(`read-back checks: grid ${JSON.stringify(g)}, lamp ${JSON.stringify(l)}`);
    // 17,576 distinct corners at each of the three shape frames, read and drawn.
    expect(g.pointsRead).toBe(17_576 * q.shapeFrames.length);
    expect(g.pointsDrawn).toBeGreaterThanOrEqual(17_576 * q.shapeFrames.length);
    expect(q.sized).toEqual([good.plan.keys.lamp]);
    const joints = q.members[good.plan.keys.lamp!]!.length;
    expect(joints).toBe(4);
    expect(l.jointSamples).toBe(joints * q.frames.length);
    expect(l.jointBetweens).toBe(joints * q.between!.length);
    expect(q.between!.length).toBeGreaterThan(30);
  });

  it("refuses the grid with one corner collapsed onto its neighbour, past 16,384 points", async () => {
    expect(await damaged("corner", "grid")).toMatch(/1 corners its own skinning draws have no drawn point of grid within \d+\.\d\d mm in the package at frame \d+/);
  }, 300_000);

  it("has the reader refuse, in plain words and before writing, a read-back over the size it may be", () => {
    const dir = mkdtempSync(join(root, "small-")), script = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "export", "blender", "readback_usd.py");
    writeFileSync(join(dir, "stage.usdz"), good.usdz);
    writeFileSync(join(dir, "query.json"), JSON.stringify({ usdz: join(dir, "stage.usdz"), frames: q.frames, between: q.between, shapeFrames: q.shapeFrames, members: q.members, sized: q.sized, maxBytes: 4096 }));
    const p = spawnSync(blenderPath!, ["-b", "--factory-startup", "--python-exit-code", "1", "--python", script, "--", join(dir, "query.json"), join(dir, "out.json")], { encoding: "utf8", timeout: 120_000 });
    expect(p.status).not.toBe(0);
    expect(p.stderr).toMatch(/STAGE-READBACK-ERROR: the read-back would be \d+ MB, over the 0 MB a read-back may be/);
    expect(existsSync(join(dir, "out.json")) || existsSync(join(dir, "out.json.bin"))).toBe(false);
  }, 120_000);

  it("refuses the lamp, whose joints change size, with one joint moved between two frames", async () => {
    const p = await damaged("nudge", "lamp");
    expect(p).toMatch(/a joint of lamp is \d+\.\d{3} mm between frames from where a player joining the stage's poses puts it/);
    // The added sample is at a time the show has none for: that is said too.
    expect(p).toMatch(/lamp has \d+ time samples? in the package at times the stage's show has no sample at/);
  }, 300_000);
});

/** A 90-joint figure three joints deep, every joint turning and growing evenly over the show: the largest read-back per member. */
function wideFigure(): Uint8Array {
  const joints: SkJoint[] = [{ name: "j0", parent: null, pos: [0, 0, 0] }];
  for (let i = 1; i < 90; i++) joints.push({ name: `j${i}`, parent: i < 3 ? `j${i - 1}` : `j${(i % 2) + 1}`, pos: [0.05 * ((i % 3) - 1), 0.1 * Math.min(i, 3) + 0.01 * (i % 7), 0.03 * (i % 5)] });
  const boxes = joints.map((j) => box(j.name, [j.pos[0] - 0.02, j.pos[1], j.pos[2] - 0.02], [j.pos[0] + 0.02, j.pos[1] + 0.04, j.pos[2] + 0.02]));
  const clip: SkClip = { name: "flex", channels: joints.slice(1).flatMap((j, i) => [
    { node: j.name, path: "rotation" as const, times: [0, 1, 2], values: [...I, ...qaxis([0, 0, 1], 0.2 + 0.01 * i), ...I] },
    { node: j.name, path: "scale" as const, times: [0, 1, 2], values: [1, 1, 1, 1.1, 1.1, 1.1, 1, 1, 1] },
  ]) };
  return makeSkeletonGlb(joints, boxes, [clip], [0.5, 0.6, 0.7]);
}

describe.skipIf(!tools.blender)("read-back size proof: four 90-joint figures whose joints change size (Blender)", () => {
  it("reads back every joint at every sample and between them, in a bounded size", async () => {
    const fig = load(wideFigure());
    const staged = stageOf(Object.fromEntries([0, 1, 2, 3].map((k) => [`f${k}`, { model: fig, clip: "flex", heightM: 0.06, at: [0.04 * k - 0.06, 0, 0] as [number, number, number] }])), 10);
    let kept = "";
    const started = Date.now();
    const r = await exportStage(staged.input, staged.bytes, { assetsTrusted: true, blenderPath, timeoutMs: 900_000, keepDir: (d) => { kept = d; } });
    try {
      if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${r.status}: ${r.message}`);
      const q = readbackQuery(r.plan);
      expect(q.sized?.length).toBe(4);
      const bin = statSync(join(kept, "out.json.bin")).size, head = statSync(join(kept, "out.json")).size;
      console.log(`four 90-joint sized figures: ${r.plan.samples.length} samples, read-back ${(bin / 1048576).toFixed(1)} MB numbers + ${(head / 1024).toFixed(1)} KB description, export ${((Date.now() - started) / 1000).toFixed(1)} s; checked ${JSON.stringify({ ...r.checked, members: undefined })}`);
      expect(r.checked.jointSamples).toBe(4 * 90 * q.frames.length);
      expect(r.checked.jointBetweens).toBe(4 * 90 * q.between!.length);
      expect(bin).toBeLessThan(64 * 1048576);
    } finally {
      if (kept) rmSync(kept, { recursive: true, force: true });
    }
  }, 1_200_000);

  it("passes a figure whose sized joints settle fast before a cut, where OpenUSD joins half-float sizes", async () => {
    // Two 3 s shots: each shot's clip settles back to rest over its last frames, about 15 degrees and 5% of size a frame,
    // three joints deep. Between two samples OpenUSD joins the package's half-float sizes and keeps the result as a half
    // again; joined at full precision instead, the joints read 0.22% off near 2.979 s and the good package was refused.
    const one = stageOf({ f0: { model: load(wideFigure()), clip: "flex", heightM: 0.06 } }, 3);
    const beat = one.scene.beats["shot-run"]!;
    const scene = { ...one.scene, beats: { s0: beat, s1: beat } };
    const shots = ["s0", "s1"].map((id, k) => ({ ...one.shots[0]!, id, title: `T${k}`, durationS: 3 }));
    const r = await exportStage(build({ scene, shots, assets: one.assets, motion: one.motion }), one.bytes, { assetsTrusted: true, blenderPath, timeoutMs: 300_000 });
    if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${r.status}: ${r.message}`);
    const q = readbackQuery(r.plan);
    expect(r.checked.jointBetweens).toBe(90 * q.between!.length);
  }, 600_000);
});
