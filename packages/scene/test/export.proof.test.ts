// The end-to-end proof: scene -> evaluate -> bake -> Blender -> USDZ -> usdchecker --arkit -> reopen -> compare.
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { evaluate, jointWorldPositions, profileOf, rigOf } from "../src/evaluate.ts";
import { cardJson, exportStage, readBackUsdz, resolveTools } from "../src/export/index.ts";
import { dist } from "../src/math.ts";
import type { Vec3 } from "../src/types.ts";
import { build } from "./fixtures/build.ts";
import { pose, proofAssets, proofScene } from "./fixtures/proof.ts";
import { makeNoAreaGlb, makeTopologyGlb, TOPOLOGY } from "./fixtures/glb-writer.ts";
import { inspectGlb } from "../src/glb/index.ts";
import { lastCode, timeAtCode } from "./fixtures/samples.ts";

const KNOWN_BLENDER = ["/Applications/Blender.app/Contents/MacOS/Blender"];
const KNOWN_USDCHECKER = ["/usr/bin/usdchecker"];
const blenderPath = process.env.STASH_BLENDER_PATH ?? KNOWN_BLENDER.find(existsSync);
const usdcheckerPath = process.env.STASH_USDCHECKER_PATH ?? KNOWN_USDCHECKER.find(existsSync);
const tools = resolveTools({ blenderPath, usdcheckerPath });
if (!tools.blender) console.warn("SKIPPED export proof: Blender not found (set STASH_BLENDER_PATH)");
if (!tools.usdchecker) console.warn("usdchecker not found (set STASH_USDCHECKER_PATH): the ARKit check will be reported as not run");

describe.skipIf(!tools.blender)("export proof (Blender)", () => {
  it("exports the proof scene, passes usdchecker --arkit and reads back what the evaluator says", async () => {
    const { input, assets } = proofScene();
    const bytesByDigest = Object.fromEntries(Object.values(assets).map((a) => [a.profile.digest, a.bytes]));
    const r = await exportStage(input, bytesByDigest, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 });
    if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${r.status}: ${r.message}`);
    expect(r.status).toBe(tools.usdchecker ? "ok" : "unvalidated");
    expect(r.revision).toBe(input.revision);
    console.log(`package ${(r.bytes / 1024).toFixed(1)} KB in ${r.ms} ms with Blender ${r.blenderVersion}`);
    console.log("members", JSON.stringify(r.members.map((m) => ({ id: m.id, tri: m.triangles, joints: m.joints, tex: m.textures.map((t) => `${t.width}x${t.height}`) }))));
    console.log("warnings", JSON.stringify(r.warnings));
    console.log("validation", JSON.stringify(r.validation));
    if (tools.usdchecker) expect(r.validation.state).toBe("passed");
    // Blender's own triangle count is the model's: the bone display shapes the importer adds are not counted.
    for (const m of r.members) if (m.id !== "sign") expect(m.triangles, m.id).toBe(profileOf(input, m.id)!.triangles);

    const frames = [0, 12, 30, 47, 60, 85, 100, 110, 125, 140, lastCode(r.plan)];
    const keys = r.plan.keys;
    const handJoints = (id: string): number[] => { const rig = rigOf(input, id)!; return [rig.arms.left.end, rig.arms.right.end, rig.legs.left.end, rig.legs.right.end]; };
    const memberQuery: Record<string, string[]> = {};
    for (const id of Object.keys(keys)) {
      const m = r.plan.data.members.find((x) => x.id === id)!;
      memberQuery[keys[id]!] = m.kind === "model" && m.joints ? handJoints(id).map((j) => m.joints!.names[j]!) : [];
    }
    const rb = await readBackUsdz(r.usdz, { frames, shapeFrames: [], members: memberQuery }, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    const { meta, members } = rb.readback;
    console.log("usd meta", JSON.stringify(meta));
    expect(meta.upAxis).toBe("Y");
    // card.json's duration is the package's own length, so the player neither cuts nor pads the show.
    const card = cardJson(input, { id: "proof", title: "Proof", triggerImage: "front.jpg" });
    expect(card.duration).toBe((meta.endTimeCode - meta.startTimeCode) / meta.timeCodesPerSecond);
    expect(meta.endTimeCode).toBe(lastCode(r.plan));
    const mpu = meta.metersPerUnit;
    let rootErr = 0, jointErr = 0, propErr = 0, hiddenOk = 0;
    for (const k of frames) {
      const t = timeAtCode(r.plan, k);
      const f = evaluate(input, t);
      for (const [id, key] of Object.entries(keys)) {
        const e = f.members[id]!, s = members[key]!.frames[String(k)]!;
        const pos = s.pos.map((x) => x * mpu) as unknown as Vec3;
        if (!e.shown) { expect(Math.max(...s.scale)).toBeLessThan(0.01); hiddenOk++; continue; }
        const d = dist(pos, e.world.positionM);
        if (id === "key") propErr = Math.max(propErr, d); else rootErr = Math.max(rootErr, d);
        const names = memberQuery[key]!;
        if (names.length) {
          const jw = jointWorldPositions(input, id, e), js = handJoints(id);
          names.forEach((n, i) => { jointErr = Math.max(jointErr, dist(s.joints[n]!.slice(0, 3).map((x) => x * mpu) as unknown as Vec3, jw[js[i]!]!)); });
        }
      }
    }
    // Not trivially true: the exported skeletons move and their meshes are bound to them.
    for (const id of ["ava", "bo"]) {
      const mq = members[keys[id]!]!, n = memberQuery[keys[id]!]![1]!;
      expect(mq.boundMeshes).toBeGreaterThan(0);
      const ps = frames.map((k) => mq.frames[String(k)]!.joints[n]!);
      const travel = Math.max(...ps.map((p) => dist(p as unknown as Vec3, ps[0] as unknown as Vec3)));
      console.log(`${id} right hand travels ${(travel * 1000).toFixed(1)} mm in the file`);
      expect(travel).toBeGreaterThan(0.01);
    }
    console.log(`evaluator vs USDZ: roots ${(rootErr * 1e6).toFixed(2)} um, hands and feet ${(jointErr * 1e6).toFixed(2)} um, held prop ${(propErr * 1e6).toFixed(2)} um, hidden samples ${hiddenOk}`);
    expect(rootErr).toBeLessThan(1e-5);
    expect(propErr).toBeLessThan(1e-5);
    expect(jointErr).toBeLessThan(1e-4);
  }, 300_000);
});

// The export must not trust its own package report: these run real Blender and real OpenUSD, then swap the written
// package for a wrong one just before the readback, and the export has to refuse both.
describe.skipIf(!tools.blender)("export proof: a wrong package is refused (Blender)", () => {
  const root = mkdtempSync(join(tmpdir(), "stash-scene-swap-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  /** Real Blender, except that after the export script succeeds the package is replaced by `swap`. */
  const swapping = (swap: Uint8Array): string => {
    const file = join(root, `swap-${++n}.usdz`), bin = join(root, `blender-${n}.sh`);
    writeFileSync(file, swap);
    writeFileSync(bin, `#!/bin/sh
'${blenderPath}' "$@"
code=$?
script=""; prev=""
for a in "$@"; do if [ "$prev" = "--python" ]; then script="$a"; fi; prev="$a"; done
case "$script" in *export_stage.py) if [ $code -eq 0 ]; then cp '${file}' stage.usdz; fi ;; esac
exit $code
`);
    chmodSync(bin, 0o755);
    return bin;
  };
  const { input, assets, scene, shots } = proofScene();
  const bytesByDigest = Object.fromEntries(Object.values(assets).map((a) => [a.profile.digest, a.bytes]));
  const profiles = Object.fromEntries(Object.values(assets).map((a) => [a.profile.digest, a.profile]));

  it("refuses a 12-byte file that names every member, even with a validator that passes", async () => {
    const checker = join(root, "checker.sh");
    writeFileSync(checker, "#!/bin/sh\nexit 0\n");
    chmodSync(checker, 0o755);
    const r = await exportStage(input, bytesByDigest, { assetsTrusted: true, blenderPath: swapping(new TextEncoder().encode("PK-fake-usdz")), usdcheckerPath: checker, timeoutMs: 240_000 });
    console.log("12-byte package:", r.status, r.status === "failed" ? `${r.reason}: ${r.message}` : "");
    expect(r).toMatchObject({ status: "failed", reason: "readback" });
  }, 300_000);

  it("refuses a valid package of another version of the stage, with one pose moved", async () => {
    const moved = structuredClone(scene) as any;
    moved.members.cake.initial = pose([0.005, 0, 0.04]);
    const other = await exportStage(build({ scene: moved, shots, assets: profiles }), bytesByDigest, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 });
    if (other.status === "needs-blender" || other.status === "failed") throw new Error(`${other.status}: ${other.message}`);
    const r = await exportStage(input, bytesByDigest, { assetsTrusted: true, blenderPath: swapping(other.usdz), usdcheckerPath, timeoutMs: 240_000 });
    console.log("moved-pose package:", r.status, r.status === "failed" ? `${r.reason}: ${r.message}` : "");
    expect(r).toMatchObject({ status: "failed", reason: "readback", message: expect.stringMatching(/the cake is .* mm from where the stage puts it/) });
  }, 600_000);
});

// Intake counts triangles the way the importer keeps them, so models with repeated or collapsed triangles export
// instead of being refused for a face count that differs from the profile.
describe.skipIf(!tools.blender)("export proof: topology the importer cleans up (L)", () => {
  it("exports duplicate faces and strips with collapsed connectors with the counted triangles", async () => {
    const load = (name: string) => {
      const bytes = makeTopologyGlb(TOPOLOGY[name]!), r = inspectGlb(bytes);
      if (!r.ok) throw new Error(r.errors.join("; "));
      return { bytes, profile: r.profile };
    };
    // "loose" also has a vertex no kept face uses, far outside the drawn square: neither side may measure it.
    const assets = { ...proofAssets(), cake: load("loose"), key: load("stripConnectors") };
    const { input } = proofScene(assets);
    expect([assets.cake.profile.triangles, assets.key.profile.triangles]).toEqual([2, 4]);
    const bytesByDigest = Object.fromEntries(Object.values(assets).map((a) => [a.profile.digest, a.bytes]));
    const r = await exportStage(input, bytesByDigest, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 });
    if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${r.status}: ${r.message}`);
    expect(r.members.find((m) => m.id === "cake")!.triangles).toBe(2);
    expect(r.members.find((m) => m.id === "key")!.triangles).toBe(4);
  }, 300_000);

  it("exports a model whose far faces have no area at the size of what it draws, not of those faces", async () => {
    const load = (kind: string) => {
      const bytes = makeNoAreaGlb(kind, 99), r = inspectGlb(bytes);
      if (!r.ok) throw new Error(r.errors.join("; "));
      expect(r.profile.nativeHeight).toBeCloseTo(1, 6);
      return { bytes, profile: r.profile };
    };
    for (const [a, b] of [["coincident", "slanted"], ["collinear", "unindexed"]] as const) {
      const assets = { ...proofAssets(), cake: load(a), key: load(b) };
      const { input } = proofScene(assets);
      const r = await exportStage(input, Object.fromEntries(Object.values(assets).map((x) => [x.profile.digest, x.bytes])), { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 });
      if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${a}, ${b}: ${r.status}: ${r.message}`);
    }
  }, 300_000);
});
