// Points that blend joints bound apart. Blender's glTF importer rests every bone at its node, without the node's
// scale, and bakes each vertex there once; a vertex whose joints were bound in different poses, or at different sizes,
// then moves unlike the file's own skinning. The plan measures that before Blender runs and refuses what shows.
import { describe, expect, it } from "vitest";
import { planExport } from "../src/export/index.ts";
import { bindSpread, inspectGlb, posedPoints } from "../src/glb/index.ts";
import { dist } from "../src/math.ts";
import type { Beat, SceneV1 } from "../src/types.ts";
import { build, MAKE_ID } from "./fixtures/build.ts";
import { FIGURE_CLIPS } from "./fixtures/clip.ts";
import { makeCreatureGlb, makeFigureGlb, type FigureOptions } from "./fixtures/glb-writer.ts";
import { pose } from "./fixtures/proof.ts";

const figure = (o: Partial<FigureOptions>) => makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.7, 0.4], unitScale: 0.01, clips: FIGURE_CLIPS, ...o });
/** A creature whose middle joint rests bent 25 degrees from the pose its mesh is bound in. */
const bent = (blend: boolean) => makeCreatureGlb({ bend: 25, clip: true, blend });
/** A figure with scaled joints (binds that include the scale, so the rest shape is unchanged) and blended weights. */
const scaledBlend = () => figure({ spreadWeights: true, jointScales: { hips: 2, "L.upper": 1.5 } });

/** The plan of one 2.5 s shot with this model: playing its clip, walking, or standing still. */
function plan(bytes: Uint8Array, how: "clip" | "walk" | "still") {
  const r = inspectGlb(bytes);
  if (!r.ok) throw new Error(r.errors.join("; "));
  const id = "beast";
  const tracks: Beat["tracks"] = how === "clip" ? { [id]: { moves: [{ from: 0, to: 1, kind: "clip", clipId: r.motion.clips[0]!.id }] } } : how === "walk" ? { [id]: { moves: [{ from: 0, to: 1, kind: "walk" }], poses: [{ at: 1, ...pose([0, 0, 0.04]) }] } } : {};
  const scene: SceneV1 = {
    version: 1, storyboardMakeId: MAKE_ID(5), card: { widthM: 0.127, heightM: 0.178 },
    viewer: { distanceM: 0.45, elevationDeg: 35, azimuthDeg: 0, sweepDeg: 40, verticalFovDeg: 50, aspect: 0.6 },
    members: { [id]: { name: "Beast", role: "character", source: { kind: "model", asset: { itemId: "item-b", digest: r.profile.digest } }, heightM: 0.06, initial: pose([0, 0, 0]), shown: true } },
    beats: { "shot-a": { needs: [{ from: 0, to: 1, kind: "visible", memberId: id }], tracks, holds: [] } },
  };
  const input = build({ scene, shots: [{ id: "shot-a", title: "It moves", caption: "It moves.", durationS: 2.5, transition: "cut" }], assets: { [r.profile.digest]: r.profile }, motion: { [r.profile.digest]: r.motion } });
  return planExport(input, { [r.profile.digest]: bytes });
}

describe("points that blend joints bound apart", () => {
  it("measures nothing where every vertex's joints agree at their bones", () => {
    expect(bindSpread(bent(false))).toBe(0);
    expect(bindSpread(figure({ spreadWeights: true }))).toBeLessThan(1e-9);
    expect(bindSpread(figure({ jointScales: { hips: 2, "L.upper": 1.5 } }))).toBe(0);
    expect(bindSpread(makeCreatureGlb({ clip: true, blend: true }))).toBeLessThan(1e-6);
  });

  it("measures how far apart the joints put a vertex when they were bound in different poses or at different sizes", () => {
    expect(bindSpread(bent(true))).toBeGreaterThan(0.05);
    expect(bindSpread(scaledBlend())).toBeGreaterThan(1);
  });

  it("skins as the importer does only where that differs: at rest, a bent creature's bound shape is the same", () => {
    const own = posedPoints(bent(true), undefined)!, imported = posedPoints(bent(true), undefined, 0, {}, undefined, undefined, true)!;
    expect(imported.length).toBe(own.length);
    expect(Math.max(...own.map((p, k) => dist(p, imported[k]!)))).toBeLessThan(1e-6);
  });

  it("refuses a creature whose blended middle moves off the file's own skinning as it plays, with a plain reason", () => {
    const r = plan(bent(true), "clip");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toMatch(/^Beast has points that blend joints bound in different poses or at different sizes, and the exporter binds every joint at its rest pose without its size, so its shape would be up to \d+\.\d\d mm off where the model puts it\. Bind the model at its rest pose and apply its joints' scale, then check it again before exporting\.$/);
  });

  it("refuses scaled joints with blended weights even standing still, where the scale alone moves the blend", () => {
    for (const how of ["still", "walk"] as const) {
      const r = plan(scaledBlend(), how);
      expect(r.ok ? "accepted" : r.message).toMatch(/up to 0\.4\d mm off where the model puts it/);
    }
  });

  it("keeps what the importer skins as the file does: a bent rest without blends, blends without scale, scale without blends", () => {
    expect(plan(bent(false), "clip").ok).toBe(true);
    expect(plan(bent(true), "still").ok).toBe(true);
    expect(plan(figure({ spreadWeights: true }), "walk").ok).toBe(true);
    expect(plan(figure({ jointScales: { hips: 2, "L.upper": 1.5 } }), "walk").ok).toBe(true);
  });
});
