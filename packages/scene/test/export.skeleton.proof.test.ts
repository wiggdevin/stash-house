// Real Blender and real OpenUSD: skeletons leave Blender at their node rest pose with node scale (A), the readback
// measures skinned shapes against the evaluator's at the first, middle and last frame (B), and a package of another
// stage is refused by more than its revision (C).
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { exportStage, planExport, readBackUsdz, readbackQuery, resolveTools, verifyReadback, type ExportResult } from "../src/export/index.ts";
import { inspectGlb } from "../src/glb/index.ts";
import { qaxis, qmul } from "../src/math.ts";
import type { AssetMotion, AssetProfile, Beat, Member, SceneV1, ShotInput, Snapshot } from "../src/types.ts";
import { build, MAKE_ID } from "./fixtures/build.ts";
import { clipScene, FIGURE_CLIPS, headQ, HEAD_DEG } from "./fixtures/clip.ts";
import { editGlbJson, makeCreatureGlb, makeFigureGlb, twice, type ClipDef, type FigureOptions, type Json } from "./fixtures/glb-writer.ts";
import { pose, proofScene } from "./fixtures/proof.ts";

const KNOWN_BLENDER = ["/Applications/Blender.app/Contents/MacOS/Blender"];
const KNOWN_USDCHECKER = ["/usr/bin/usdchecker"];
const blenderPath = process.env.STASH_BLENDER_PATH ?? KNOWN_BLENDER.find(existsSync);
const usdcheckerPath = process.env.STASH_USDCHECKER_PATH ?? KNOWN_USDCHECKER.find(existsSync);
const tools = resolveTools({ blenderPath, usdcheckerPath });
if (!tools.blender) console.warn("SKIPPED skeleton export proof: Blender not found (set STASH_BLENDER_PATH)");

type Model = { bytes: Uint8Array; profile: AssetProfile; motion: AssetMotion };
const load = (bytes: Uint8Array): Model => {
  const r = inspectGlb(bytes);
  if (!r.ok) throw new Error(r.errors.join("; "));
  return { bytes, profile: r.profile, motion: r.motion };
};
const figure = (o: Partial<FigureOptions>) => load(makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.7, 0.4], unitScale: 0.01, clips: FIGURE_CLIPS, ...o }));

/** One 2.5 s shot with these models side by side; a model with a clip plays it for the whole shot. */
function stage(models: Record<string, { model: Model; clip?: string; walk?: boolean }>): { input: Snapshot; bytes: Record<string, Uint8Array> } {
  const members: Record<string, Member> = {};
  const needs: Beat["needs"][number][] = [], tracks: Record<string, Beat["tracks"][string]> = {};
  Object.entries(models).forEach(([id, { model, clip, walk }], i) => {
    members[id] = { name: id, role: "character", source: { kind: "model", asset: { itemId: `item-${id}`, digest: model.profile.digest } }, heightM: 0.06, initial: pose([-0.04 + 0.04 * i, 0, 0]), shown: true };
    needs.push({ from: 0, to: 1, kind: "visible", memberId: id });
    if (walk) tracks[id] = { moves: [{ from: 0, to: 1, kind: "walk" }], poses: [{ at: 1, ...pose([-0.04 + 0.04 * i, 0, 0.04]) }] };
    if (clip) tracks[id] = { moves: [{ from: 0, to: 1, kind: "clip", clipId: clip }] };
  });
  const beat: Beat = { needs, tracks, holds: [] };
  const scene: SceneV1 = {
    version: 1, storyboardMakeId: MAKE_ID(5), card: { widthM: 0.127, heightM: 0.178 },
    viewer: { distanceM: 0.45, elevationDeg: 35, azimuthDeg: 0, sweepDeg: 40, verticalFovDeg: 50, aspect: 0.6 },
    members, beats: { "shot-a": beat },
  };
  const shots: ShotInput[] = [{ id: "shot-a", title: "They stand", caption: "They stand.", durationS: 2.5, transition: "cut" }];
  const all = Object.values(models).map((m) => m.model);
  const input = build({
    scene, shots,
    assets: Object.fromEntries(all.map((m) => [m.profile.digest, m.profile])),
    motion: Object.fromEntries(all.filter((m) => m.motion.clips.length).map((m) => [m.profile.digest, m.motion])),
  });
  return { input, bytes: Object.fromEntries(all.map((m) => [m.profile.digest, m.bytes])) };
}

const ok = (r: ExportResult) => {
  if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${r.status}: ${r.message}`);
  expect(r.status).toBe(tools.usdchecker ? "ok" : "unvalidated");
  if (tools.usdchecker) expect(r.validation.state).toBe("passed");
  return r;
};

/** A GLB with another file's animations put back (node indices are the same; the binary chunk is shared). */
const withAnimations = (target: Uint8Array, from: Uint8Array): Uint8Array => {
  let anims: unknown;
  editGlbJson(from, (j) => { anims = j.animations; });
  return editGlbJson(target, (j) => { j.animations = anims as Json[]; });
};

describe.skipIf(!tools.blender)("export proof: skeletons at their node rest, skinned shapes (A, B)", () => {
  const root = mkdtempSync(join(tmpdir(), "stash-scene-skel-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("exports ready rigs with scaled joints and a hidden near-zero leaf, and a bent creature with a hidden horn, shapes checked at three frames", async () => {
    const { input, bytes } = stage({
      // A: joints with uniform scale other than 1 (the whole rig, and one arm again), playing a clip.
      tall: { model: figure({ jointScales: { hips: 2, "L.upper": 1.5 } }), clip: "sway" },
      // A and B(2): an extra leaf joint scaled to 1e-4 with weighted vertices, standing still.
      hatted: { model: figure({ tinyLeaf: true }) },
      // B(1)(2): a creature whose bind pose is not its node rest, with a near-zero horn: detected, not playable.
      beast: { model: load(makeCreatureGlb({ bend: 25, tinyHorn: true, jointScale: 1.5 })) },
    });
    expect(input.assets[input.scene.members.beast!.source.kind === "model" ? input.scene.members.beast!.source.asset.digest : ""]!.rig.status).toBe("detected");
    const r = ok(await exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 }));
    // The readback inside the export compared skinned shapes; read them again to see the comparison is not idle.
    const q = readbackQuery(r.plan);
    expect(q.shapeFrames).toEqual([0, 30, 60]);
    const rb = await readBackUsdz(r.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    expect(verifyReadback(input, r.plan, q, rb.readback)).toEqual([]);
    const tall = rb.readback.members[r.plan.keys.tall!]!;
    expect(tall.boundMeshes).toBeGreaterThan(0);
    const [a, b] = [tall.shapes["0"]!, tall.shapes["30"]!];
    // At 1.25 s the sway leans the spine forward: the skinned shape moves, not only the joints.
    expect(Math.abs(a.max[1] - b.max[1]) + Math.abs(a.min[1] - b.min[1])).toBeGreaterThan(1e-3);
  }, 300_000);

  it("exports a rig with a second joint-weight set and a rig scaled to 0.0005 at its root, both swaying, as the file skins them", async () => {
    const spread = figure({ spreadWeights: true }), small = figure({ jointScales: { hips: 0.0005 } });
    const { input, bytes } = stage({ spread: { model: spread, clip: "sway" }, small: { model: small, clip: "sway" } });
    const r = ok(await exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 }));
    const q = readbackQuery(r.plan);
    const rb = await readBackUsdz(r.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    expect(verifyReadback(input, r.plan, q, rb.readback)).toEqual([]);
    // Not idle: the second set changes the skinned shape (each box follows its parent half way), and the small rig's
    // joint turns are compared, not skipped as hidden parts.
    const one = figure({});
    expect(spread.profile.nativeHeight).toBeCloseTo(one.profile.nativeHeight, 6);
    const smallJoints = Object.values(rb.readback.members[r.plan.keys.small!]!.frames["30"]!.joints);
    expect(smallJoints.length).toBeGreaterThan(0);
    const turned = structuredClone(rb.readback), t = Object.values(turned.members[r.plan.keys.small!]!.frames["30"]!.joints)[0]!;
    t.splice(3, 4, ...qmul([t[3], t[4], t[5], t[6]], qaxis([1, 0, 0], Math.PI / 180)));
    expect(verifyReadback(input, r.plan, q, turned).join(" | ")).toMatch(/a joint of small is turned/);
  }, 300_000);

  it("keeps a walking figure's motion when a joint hides its part by shrinking to nearly nothing", async () => {
    // Below about 0.00046 one joint used to cost the whole figure its motion in the package.
    const model = (s: number) => load(editGlbJson(makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.6, 0.8], tinyLeaf: true }), (j) => { (j.nodes as Json[]).find((n) => /HeadTop/.test(String(n.name)))!.scale = [s, s, s]; }));
    const { input, bytes } = stage({ small: { model: model(1e-4), walk: true }, least: { model: model(1e-7), walk: true } });
    ok(await exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 }));
  }, 300_000);

  it("keeps a walking figure's motion when a hidden part's joint is under its feet, outside the drawn shape", async () => {
    const { input, bytes } = stage({
      least: { model: figure({ through: { part: "below", scale: 1e-7 } }), walk: true },
      small: { model: figure({ through: { part: "below", scale: 1e-4 } }), walk: true },
    });
    ok(await exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 }));
  }, 300_000);

  it("expects a hidden part where it is drawn: between two joints, or nowhere when it is too small to have an area", async () => {
    const { input, bytes } = stage({
      split: { model: figure({ through: { part: "split", scale: 1e-4 } }), walk: true },
      dust: { model: figure({ through: { part: "dust", scale: 1e-4 } }), walk: true },
      two: { model: load(twice(figure({ unitScale: 0.00025, clips: [] }).bytes)), walk: true },
    });
    ok(await exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 }));
  }, 300_000);

  it("floors a tiny joint only on the skeleton Blender animates: a second skeleton's hidden part stays hidden", async () => {
    // Two independent skeletons. The first (the rig) draws its part under the feet at full size; the second hides its
    // part far below by a joint scaled to 1e-5, where it has no area, though it would at the floor's 0.0005. Blender
    // keeps only the animated skeleton's joints at the floor, so the readback must not expect the second part there.
    const one = figure({ through: { part: "below", scale: 1e-5 }, clips: [] }).bytes;
    const model = load(editGlbJson(twice(one), (j) => {
      const nodes = j.nodes as Json[];
      nodes.find((n) => n.name === "Pin_pin")!.scale = [1, 1, 1];
      const far = nodes.find((n) => n.name === "Pin_pin_2")!;
      far.translation = (far.translation as number[]).map((x) => x * 2);
    }));
    const { input, bytes } = stage({ two: { model, walk: true } });
    const p = planExport(input, bytes);
    if (!p.ok) throw new Error(p.message);
    // The file's tiny joint is on the second skeleton only, so the readback floors nothing.
    expect(p.plan.floored).toEqual({ member_0: [] });
    ok(await exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 }));
  }, 300_000);

  it("floors a second skeleton's tiny joint when it shares the rig's armature, as Blender does", async () => {
    // The same two skeletons, both under one parent node: Blender's importer puts them in one armature and floors both,
    // so the readback must expect the second part as a speck at the floor, not hidden.
    const one = figure({ through: { part: "below", scale: 1e-5 }, clips: [] }).bytes;
    const model = load(editGlbJson(twice(one), (j) => {
      const nodes = j.nodes as Json[];
      nodes.find((n) => n.name === "Pin_pin")!.scale = [1, 1, 1];
      const far = nodes.find((n) => n.name === "Pin_pin_2")!;
      far.translation = (far.translation as number[]).map((x) => x * 2);
      const a = nodes.find((n) => n.name === "Armature")!, a2 = nodes.find((n) => n.name === "Armature_2")!;
      (a.children as number[]).push(...(a2.children as number[]));
      a2.children = [];
    }));
    const { input, bytes } = stage({ two: { model, walk: true } });
    const p = planExport(input, bytes);
    if (!p.ok) throw new Error(p.message);
    expect(p.plan.floored.member_0).toHaveLength(1);
    ok(await exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 }));
  }, 300_000);

  it("exports a part drawn at full size through a joint just large enough to keep", async () => {
    const { input, bytes } = stage({ pin: { model: figure({ through: { part: "full", scale: 0.0005 } }), walk: true }, rigid: { model: figure({ through: { part: "rigid", scale: 0.0005 } }), walk: true } });
    ok(await exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 }));
  }, 300_000);

  it("skins weights that do not add up to 1 as the package does: scaled to 1, point for point", async () => {
    // Every corner shared between its joint and the joint's parent, the two weights adding up to 0.6 or 1.4.
    for (const w of [[0.3, 0.3], [0.7, 0.7]] as [number, number][]) {
      const { input, bytes } = stage({ w: { model: figure({ spreadWeights: true, weightPair: w }), walk: true } });
      const r = ok(await exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 }));
      const q = readbackQuery(r.plan);
      const rb = await readBackUsdz(r.usdz, q, { assetsTrusted: true, blenderPath });
      if (!rb.ok) throw new Error(rb.message);
      expect(verifyReadback(input, r.plan, q, rb.readback), String(w)).toEqual([]);
    }
  }, 600_000);

  it("draws a part parented to a joint of a centimetre rig where the model draws it, not a bone's length off", async () => {
    // Blender's importer moves such a part back from the bone's tip by the file's length, not the bone's own (the
    // file's over the rig's 0.01 scale): unfixed, the brooch lands 99 hundredths of its bone's length off the chest.
    const { input, bytes } = stage({ brooch: { model: figure({ through: { part: "rigid", scale: 1 } }), walk: true } });
    const r = ok(await exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 }));
    const q = readbackQuery(r.plan);
    const rb = await readBackUsdz(r.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    expect(verifyReadback(input, r.plan, q, rb.readback)).toEqual([]);
  }, 300_000);

  it("compares the turn of a full-size part whose joint is scaled to 0.0005, not taking it for a hidden one", async () => {
    // The inverse bind undoes the joint's scale, so the head draws at full size.
    const turned = (d: number): ClipDef[] => FIGURE_CLIPS.map((c) => (c.name !== "sway" ? c : { ...c, channels: c.channels.map((ch) => (ch.joint !== "head" ? ch : { ...ch, values: [[0, 0, 0, 1], headQ(d), [0, 0, 0, 1]].flatMap((q) => [...q]) })) }));
    const at = (d: number) => stage({ nod: { model: figure({ jointScales: { head: 0.0005 }, clips: turned(d) }), clip: "sway" } });
    const plus = at(HEAD_DEG), minus = at(-HEAD_DEG);
    const [good, other] = await Promise.all([plus, minus].map((s) => exportStage(s.input, s.bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 })));
    const g = ok(good!), o = ok(other!), q = readbackQuery(g.plan);
    const rb = await readBackUsdz(o.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    const problems = verifyReadback(plus.input, g.plan, q, rb.readback).join(" | ");
    expect(problems).not.toMatch(/mm from where|mm off its/);
    expect(problems).toMatch(/a joint of nod is turned 60\.\d\d degrees from how the stage turns it/);
  }, 300_000);

  it("exports a standing creature whose blended middle was bound in another pose: at rest the importer skins it as the file does", async () => {
    // Playing, its blend moves off the file's skinning and the plan refuses it (see export.bind.test.ts); standing, it is kept.
    const { input, bytes } = stage({ beast: { model: load(makeCreatureGlb({ bend: 25, clip: true, blend: true })) } });
    const r = ok(await exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 }));
    const q = readbackQuery(r.plan);
    const rb = await readBackUsdz(r.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    expect(rb.readback.members[r.plan.keys.beast!]!.boundMeshes).toBeGreaterThan(0);
    expect(verifyReadback(input, r.plan, q, rb.readback)).toEqual([]);
  }, 300_000);

  it("drops the pose a file's clip leaves on an unanimated skeleton (A: a creature imported with its clip's pose)", async () => {
    // Only the clip's first key: it cannot play (a single frame), so the creature keeps no skeleton and the plan keys
    // no joints, yet Blender's importer still leaves that first pose (root 2.4 down, middle turned 50 degrees).
    const raw = editGlbJson(makeCreatureGlb({ clip: true, tinyHorn: true }), (j) => {
      for (const s of (j.animations as Json[])[0]!.samplers as Json[]) for (const k of [s.input, s.output] as number[]) {
        const acc = (j.accessors as Json[])[k]!;
        acc.count = 1;
        if (acc.max) { acc.min = [0]; acc.max = [0]; }
      }
    });
    const beast = load(raw);
    expect(beast.profile.refusedClips).toEqual([{ id: "run", reason: "it has a single frame, so it never changes the pose" }]);
    const { input, bytes } = stage({ beast: { model: beast } });
    const planned = planExport(input, bytes);
    if (!planned.ok) throw new Error(planned.message);
    const key = planned.plan.keys.beast!;
    const pm = planned.plan.data.members.find((x) => x.id === "beast")!;
    expect(pm.kind === "model" && pm.joints).toBeFalsy();
    // Put the file's own clip back into the GLB Blender imports, as an export without the strip would see it.
    const unstripped = join(root, "unstripped.glb");
    writeFileSync(unstripped, withAnimations(planned.plan.files[`${key}.glb`]!, raw));
    const bin = join(root, "blender-unstripped.sh");
    writeFileSync(bin, `#!/bin/sh
script=""; prev=""
for a in "$@"; do if [ "$prev" = "--python" ]; then script="$a"; fi; prev="$a"; done
case "$script" in *export_stage.py) cp '${unstripped}' '${key}.glb' ;; esac
exec '${blenderPath}' "$@"
`);
    chmodSync(bin, 0o755);
    ok(await exportStage(input, bytes, { assetsTrusted: true, blenderPath: bin, usdcheckerPath, timeoutMs: 240_000 }));
  }, 300_000);
});

describe.skipIf(!tools.blender)("export proof: a package of another stage is refused by more than its revision (C)", () => {
  /** Read `other` back as if it were the package of `good`, and keep every problem except the revision. */
  const against = async (good: Extract<ExportResult, { usdz: Uint8Array }>, input: Snapshot, other: ExportResult) => {
    if (other.status === "needs-blender" || other.status === "failed") throw new Error(`${other.status}: ${other.message}`);
    const q = readbackQuery(good.plan);
    const rb = await readBackUsdz(other.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    const textWidthM = Object.fromEntries(good.members.flatMap((m) => (m.textWidthM !== undefined ? [[m.id, m.textWidthM]] : [])));
    const all = verifyReadback(input, good.plan, q, rb.readback, { textWidthM });
    expect(all).toContain("the package holds a different version of the stage");
    return all.filter((p) => p !== "the package holds a different version of the stage").join(" | ");
  };
  const run = (input: Snapshot, bytes: Record<string, Uint8Array>) => exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 });

  const { input, assets, scene, shots } = proofScene();
  const bytes = Object.fromEntries(Object.values(assets).map((a) => [a.profile.digest, a.bytes]));
  const profiles = Object.fromEntries(Object.values(assets).map((a) => [a.profile.digest, a.profile]));

  it("HELLO is not GOODBYE: the lettering written on the member and its width both differ", async () => {
    const good = ok(await run(input, bytes));
    expect(good.members.find((m) => m.id === "sign")!.textWidthM).toBeGreaterThan(0);
    const bye = structuredClone(scene) as any;
    bye.members.sign.source.text = "GOODBYE";
    for (const b of Object.values(bye.beats) as any[]) for (const n of b.needs) if (n.kind === "lettering") n.text = "GOODBYE";
    const problems = await against(good, input, await run(build({ scene: bye, shots, assets: profiles }), bytes));
    expect(problems).toMatch(/the sign does not read "HELLO" in the package/);
    expect(problems).toMatch(/the sign is .* mm wide in the package at frame 0, not the .* mm its lettering was set at/);
  }, 600_000);

  it("one extra member is found by listing the package, not the query", async () => {
    const good = ok(await run(input, bytes));
    const more = structuredClone(scene) as any;
    more.members.zz = { ...structuredClone(more.members.key), name: "the spare key", initial: pose([0.05, 0, 0.05]) };
    const problems = await against(good, input, await run(build({ scene: more, shots, assets: profiles }), bytes));
    expect(problems).toMatch(/the package has 1 member the stage does not/);
  }, 600_000);

  it("a head turned -30 degrees instead of +30 is found by the joint turn alone", async () => {
    const turned = (d: number): ClipDef[] => FIGURE_CLIPS.map((c) => (c.name !== "sway" ? c : { ...c, channels: c.channels.map((ch) => (ch.joint !== "head" ? ch : { ...ch, values: [[0, 0, 0, 1], headQ(d), [0, 0, 0, 1]].flatMap((q) => [...q]) })) }));
    const plus = clipScene(true, turned(HEAD_DEG)), minus = clipScene(true, turned(-HEAD_DEG));
    const bytesOf = (s: ReturnType<typeof clipScene>) => ({ [s.fig.profile.digest]: s.fig.bytes, [s.cup.profile.digest]: s.cup.bytes });
    const good = ok(await run(plus.input, bytesOf(plus)));
    const problems = await against(good, plus.input, await run(minus.input, bytesOf(minus)));
    // The head turns about its own axis: its joint does not move, and its box is as wide either way.
    expect(problems).not.toMatch(/mm from where|mm off its/);
    expect(problems).toMatch(/a joint of Fig is turned 60\.\d\d degrees from how the stage turns it/);
  }, 600_000);
});
