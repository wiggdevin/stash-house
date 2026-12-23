// Real Blender and real OpenUSD: jumps held where the evaluator has them (a float32 STEP key just after a frame, a
// visibility change a hair after one, one at the show's very end) export and read back, joints included between
// frames; a part hanging from a skeleton mirrored along all three axes is refused in plain words.
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { exportStage, readBackUsdz, readbackQuery, resolveTools, verifyReadback, type ExportResult } from "../src/export/index.ts";
import { inspectGlb } from "../src/glb/index.ts";
import type { Quat, SceneV1, Snapshot } from "../src/types.ts";
import { build, MAKE_ID } from "./fixtures/build.ts";
import { clipScene, FIGURE_CLIPS, headQ } from "./fixtures/clip.ts";
import { editGlbJson, makeFigureGlb, type Json } from "./fixtures/glb-writer.ts";
import { pose } from "./fixtures/proof.ts";

const KNOWN_BLENDER = ["/Applications/Blender.app/Contents/MacOS/Blender"];
const KNOWN_USDCHECKER = ["/usr/bin/usdchecker"];
const blenderPath = process.env.STASH_BLENDER_PATH ?? KNOWN_BLENDER.find(existsSync);
const usdcheckerPath = process.env.STASH_USDCHECKER_PATH ?? KNOWN_USDCHECKER.find(existsSync);
const tools = resolveTools({ blenderPath, usdcheckerPath });
if (!tools.blender) console.warn("SKIPPED instants proof: Blender not found (set STASH_BLENDER_PATH)");
const I: Quat = [0, 0, 0, 1];

const run = (input: Snapshot, bytes: Record<string, Uint8Array>) => exportStage(input, bytes, { assetsTrusted: true, blenderPath, usdcheckerPath, timeoutMs: 240_000 });
const ok = (r: ExportResult) => {
  if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${r.status}: ${r.message}`);
  expect(r.status).toBe(tools.usdchecker ? "ok" : "unvalidated");
  return r;
};

describe.skipIf(!tools.blender)("export proof: one instant for every jump", () => {
  it("exports a float32 STEP key at 52/24 s held at frame 52, and reads every joint back between frames", async () => {
    const raise = { name: "raise", channels: [...FIGURE_CLIPS[0]!.channels, { joint: "head", path: "rotation" as const, interpolation: "STEP" as const, times: [0, 52 / 24, 3], values: [I, headQ(90), headQ(90)].flatMap((q) => [...q]) }] };
    const s = clipScene(true, [raise, FIGURE_CLIPS[1]!]);
    const input = build({ scene: s.scene, shots: s.shots.map((x) => (x.id === "shot-raise" ? { ...x, durationS: 3 } : x)), assets: s.assets, motion: s.motion });
    const r = ok(await run(input, { [s.fig.profile.digest]: s.fig.bytes, [s.cup.profile.digest]: s.cup.bytes }));
    expect(r.plan.samples).toContainEqual({ tick: 51_999, code: 51.999 });
    expect(r.plan.samples).toContainEqual({ tick: 52_000, code: 52 });
    const q = readbackQuery(r.plan), rb = await readBackUsdz(r.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    const fig = rb.readback.members[r.plan.keys.fig!]!;
    const near = q.between!.find((c) => c > 51 && c < 52)!;
    expect(Object.keys(fig.between[String(near)]!.joints).length).toBeGreaterThan(20);
    expect(verifyReadback(input, r.plan, q, rb.readback)).toEqual([]);
  }, 300_000);

  it("exports a member shown at u=0.666667 of a one-second shot and one hidden at the show's very end", async () => {
    const s = clipScene();
    const sway = s.scene.beats["shot-sway"]!;
    const scene = { ...s.scene, beats: { ...s.scene.beats, "shot-sway": { ...sway, tracks: { ...sway.tracks, cup: { visibility: [{ at: 0, shown: false }, { at: 0.666667, shown: true }, { at: 1, shown: false }] } } } } };
    const input = build({ scene, shots: s.shots.map((x) => (x.id === "shot-sway" ? { ...x, durationS: 1 } : x)), assets: s.assets, motion: s.motion });
    const r = ok(await run(input, { [s.fig.profile.digest]: s.fig.bytes, [s.cup.profile.digest]: s.cup.bytes }));
    const end = r.plan.samples.at(-1)!;
    expect(r.plan.samples).toContainEqual({ tick: 63_999, code: 63.999 });
    expect(r.plan.samples).toContainEqual({ tick: 64_000, code: 64 });
    expect(r.plan.samples.at(-2)!.tick).toBe(end.tick - 1);
  }, 300_000);

  it("refuses, in plain words, a part hanging from a joint of a skeleton mirrored along all three axes", async () => {
    const bytes = editGlbJson(makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.7, 0.4], unitScale: 0.01, clips: FIGURE_CLIPS, through: { part: "rigid", scale: 1 } }), (j) => {
      (j.nodes as Json[]).find((n) => n.name === "Armature")!.scale = [-0.01, -0.01, -0.01];
    });
    const m = inspectGlb(bytes);
    if (!m.ok) throw new Error(m.errors.join("; "));
    const scene: SceneV1 = {
      version: 1, storyboardMakeId: MAKE_ID(5), card: { widthM: 0.127, heightM: 0.178 },
      viewer: { distanceM: 0.45, elevationDeg: 35, azimuthDeg: 0, sweepDeg: 40, verticalFovDeg: 50, aspect: 0.6 },
      members: { b: { name: "b", role: "character", source: { kind: "model", asset: { itemId: "item-b", digest: m.profile.digest } }, heightM: 0.06, initial: pose([0, 0, 0]), shown: true } },
      beats: { "shot-a": { needs: [], tracks: { b: { moves: [{ from: 0, to: 1, kind: "walk" }], poses: [{ at: 1, ...pose([0, 0, 0.04]) }] } }, holds: [] } },
    };
    const input = build({ scene, shots: [{ id: "shot-a", title: "It walks", caption: "It walks.", durationS: 2.5, transition: "cut" }], assets: { [m.profile.digest]: m.profile }, motion: { [m.profile.digest]: m.motion } });
    const r = await run(input, { [m.profile.digest]: bytes });
    expect(r.status).toBe("failed");
    expect(r.status === "failed" && r.message).toMatch(/a part hangs from a joint of a skeleton mirrored along all three axes, which Blender's importer places off where the model draws it/);
  }, 300_000);
});
