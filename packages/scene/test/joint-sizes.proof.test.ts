// Real Blender and real OpenUSD: a lamp whose bulb grows from nothing and whose stalk squashes unevenly under a
// turning, sheared arm, then only swells slowly at the base (0.001 a frame) and steps the arm up 0.6% and holds, comes
// back from the package at every frame as the evaluator sized it. A second lamp plays the same clip later, beside an
// animal whose clip sizes nothing. OpenUSD's sparse writer drops such slow and small changes of size (it holds the
// earlier half-float value) unless every frame is written again; a package with a size frozen like that for six frames
// is refused by the read-back.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportStage, readBackUsdz, readbackQuery, resolveTools, verifyReadback, type ExportResult } from "../src/export/index.ts";
import { qaxis } from "../src/math.ts";
import type { Quat } from "../src/types.ts";
import { build } from "./fixtures/build.ts";
import { load, makeAnimalGlb, stageOf, type SkClip } from "./fixtures/animal.ts";
import { makeLampGlb } from "./fixtures/lamp.ts";

const I: Quat = [0, 0, 0, 1];
const KNOWN_BLENDER = ["/Applications/Blender.app/Contents/MacOS/Blender"];
const KNOWN_USDCHECKER = ["/usr/bin/usdchecker"];
const blenderPath = process.env.STASH_BLENDER_PATH ?? KNOWN_BLENDER.find(existsSync);
const usdcheckerPath = process.env.STASH_USDCHECKER_PATH ?? KNOWN_USDCHECKER.find(existsSync);
const tools = resolveTools({ blenderPath, usdcheckerPath });
if (!tools.blender) console.warn("SKIPPED joint size export proof: Blender not found (set STASH_BLENDER_PATH)");

const ok = (r: ExportResult) => {
  if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${r.status}: ${r.message}`);
  expect(r.status).toBe(tools.usdchecker ? "ok" : "unvalidated");
  return r;
};

/**
 * 2 s. In the first second the bulb grows from nothing and the stalk squashes unevenly and back, shearing the turning
 * arm. In the second only small changes are left: the base swells 0.001 a frame and the arm steps up 0.6% at 1.5 s and
 * holds. Those are what the sparse writer dropped: it skips a frame whose sizes all differ from the last by little.
 */
const SHOW: SkClip = { name: "show", channels: [
  { node: "base", path: "scale", times: [0, 2], values: [1, 1, 1, 1.048, 1.048, 1.048] },
  { node: "stalk", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 1.4, 0.6, 1.4, 1, 1, 1] },
  { node: "bulb", path: "scale", times: [0, 1], values: [0, 0, 0, 1.5, 1.5, 1.5] },
  { node: "side", path: "rotation", times: [0, 1, 2], values: [...I, ...qaxis([0, 0, 1], Math.PI / 4), ...I] },
  { node: "side", path: "scale", interpolation: "STEP", times: [0, 1.5, 2], values: [1, 1, 1, 1.006, 1.006, 1.006, 1.006, 1.006, 1.006] },
] };

/** Rewrites a package: one joint of one skeleton holds frame `from - 1`'s size through frame `to`, as the sparse writer did. */
const FREEZE = `
import os, sys, shutil, zipfile
from pxr import Sdf, Usd, UsdSkel, UsdUtils
src, dst, joint, f0, f1 = sys.argv[sys.argv.index("--") + 1:]
f0, f1 = int(f0), int(f1)
work = dst + ".dir"
with zipfile.ZipFile(src) as z:
    root = z.namelist()[0]
    z.extractall(work)
st = Usd.Stage.Open(os.path.join(work, root))
hit = 0
for p in st.Traverse():
    if not p.IsA(UsdSkel.Animation):
        continue
    a = UsdSkel.Animation(p)
    names = [str(t).split("/")[-1] for t in a.GetJointsAttr().Get()]
    if joint not in names:
        continue
    k, attr = names.index(joint), a.GetScalesAttr()
    held = attr.Get(f0 - 1)[k]
    for f in range(f0, f1 + 1):
        v = list(attr.Get(f))
        v[k] = held
        attr.Set(v, f)
    hit += 1
assert hit == 1, hit
st.GetRootLayer().Save()
assert UsdUtils.CreateNewUsdzPackage(Sdf.AssetPath(os.path.join(work, root)), dst)
shutil.rmtree(work)
`;

describe.skipIf(!tools.blender)("joint size export proof (Blender)", () => {
  const lamp = load(makeLampGlb([SHOW])), animal = load(makeAnimalGlb());
  const staged = stageOf({
    a: { model: lamp, clip: "show", heightM: 0.08 },
    b: { model: lamp, clip: "show", at: [0.12, 0, 0], heightM: 0.08 },
    c: { model: animal, clip: "run", at: [-0.12, 0, 0], heightM: 0.05 },
  }, 2.5);
  // The second lamp starts its clip 0.75 s later, so the two skeletons hold different sizes at every frame.
  staged.scene.beats["shot-run"]!.tracks.b!.moves![0]!.from = 0.3;
  const input = build({ scene: staged.scene, shots: staged.shots, assets: staged.assets, motion: staged.motion });
  const run = () => exportStage(input, staged.bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 300_000 });
  let good: ReturnType<typeof ok> | undefined;

  it("comes back ok: every joint size of both lamps at every frame, the animal untouched by them", async () => {
    good = ok(await run());
    const q = readbackQuery(good.plan);
    // Both lamps are read as sized, the animal is not; every frame is read.
    expect([...(q.sized ?? [])].sort()).toEqual([good.plan.keys.a, good.plan.keys.b].sort());
    expect(q.frames).toHaveLength(good.plan.baked.times.length);
    const rb = await readBackUsdz(good.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    expect(verifyReadback(input, good.plan, q, rb.readback)).toEqual([]);
    console.log(`joint size export: ${good.plan.baked.times.length} frames, ${(good.bytes / 1024).toFixed(1)} KB`);
  }, 900_000);

  it("refuses a package whose base holds its size for six frames, 0.6% short", async () => {
    const r = good ?? ok(await run());
    const a = r.plan.data.members.find((m) => m.id === "a")!;
    if (a.kind !== "model" || !a.joints) throw new Error("the lamp was exported without its skeleton");
    const base = a.joints.names[0]!;
    const dir = mkdtempSync(join(tmpdir(), "joint-sizes-"));
    try {
      const src = join(dir, "good.usdz"), dst = join(dir, "frozen.usdz"), script = join(dir, "freeze.py");
      writeFileSync(src, r.usdz);
      writeFileSync(script, FREEZE);
      // Frames 30 to 35 (1.25 to 1.46 s): the base should swell 0.6% more over them.
      const p = spawnSync(blenderPath!, ["-b", "--factory-startup", "--python-exit-code", "1", "--python", script, "--", src, dst, base, "30", "35"], { encoding: "utf8", timeout: 300_000 });
      if (p.status !== 0) throw new Error(`freeze failed: ${p.stderr.slice(-500)}`);
      const q = readbackQuery(r.plan);
      const rb = await readBackUsdz(new Uint8Array(readFileSync(dst)), q, { assetsTrusted: true, blenderPath });
      if (!rb.ok) throw new Error(rb.message);
      const problems = verifyReadback(input, r.plan, q, rb.readback).filter((x) => x !== "the package holds a different version of the stage");
      console.log(`frozen size package: ${problems.length} problems, e.g. ${problems.slice(0, 2).join(" | ")}`);
      expect(problems.join(" | ")).toMatch(/a joint of a is 0\.[3-9]\d% off the size and turn the stage gives it/);
      expect(problems.join(" | ")).not.toMatch(/of [bc] /);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 900_000);
});
