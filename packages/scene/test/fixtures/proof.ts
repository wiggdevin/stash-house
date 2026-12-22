// The end-to-end proof scene: two calibrated figures with different rest poses and bone roll, a prop handed between
// them, lettering, a late entrance, a reordered shot and a rig that cannot animate. All synthetic.
import { inspectGlb } from "../../src/glb/index.ts";
import { qaxis, qyaw } from "../../src/math.ts";
import type { AssetProfile, Beat, Member, Pose, SceneV1, ShotInput, Snapshot, Vec3 } from "../../src/types.ts";
import { build, MAKE_ID } from "./build.ts";
import { makeFigureGlb, makePropGlb, makeSnakeGlb } from "./glb-writer.ts";

export type Asset = { bytes: Uint8Array; profile: AssetProfile };
const load = (bytes: Uint8Array): Asset => {
  const r = inspectGlb(bytes);
  if (!r.ok) throw new Error(r.errors.join("; "));
  return { bytes, profile: r.profile };
};

export function proofAssets() {
  return {
    ava: load(makeFigureGlb({ rest: "arms-out", naming: "mixamo", rollDeg: 0, color: [0.85, 0.35, 0.25] })),
    bo: load(makeFigureGlb({ rest: "arms-down", naming: "rigify", rollDeg: 90, color: [0.2, 0.45, 0.85] })),
    key: load(makePropGlb([0.1, 0.4, 0.05], [0.95, 0.75, 0.1], true)),
    cake: load(makePropGlb([0.5, 0.3, 0.5], [0.9, 0.9, 0.85], false)),
    snake: load(makeSnakeGlb()),
  };
}

export const pose = (p: Vec3, yawDeg = 0): Pose => ({ positionM: p, rotation: qyaw((yawDeg * Math.PI) / 180) });
const model = (itemId: string, a: Asset) => ({ kind: "model" as const, asset: { itemId, digest: a.profile.digest } });

export function proofScene(assets = proofAssets()): { scene: SceneV1; shots: ShotInput[]; input: Snapshot; assets: ReturnType<typeof proofAssets> } {
  const members: Record<string, Member> = {
    ava: { name: "Ava", role: "character", source: model("item-ava", assets.ava), heightM: 0.08, initial: pose([-0.07, 0, 0], 90), shown: true },
    bo: { name: "Bo", role: "character", source: model("item-bo", assets.bo), heightM: 0.075, initial: pose([0.026, 0, 0], -90), shown: true },
    key: { name: "the key", role: "prop", source: model("item-key", assets.key), heightM: 0.02, initial: pose([-0.05, 0, 0.03]), shown: true },
    cake: { name: "the cake", role: "prop", source: model("item-cake", assets.cake), heightM: 0.02, initial: pose([0, 0, 0.045]), shown: false },
    sign: { name: "the sign", role: "lettering", source: { kind: "text", text: "HELLO", color: "#ffcc00" }, heightM: 0.012, initial: pose([0, 0.05, -0.05]), shown: true },
    snake: { name: "the snake", role: "character", source: model("item-snake", assets.snake), heightM: 0.02, initial: pose([0.06, 0, -0.04], -90), shown: true },
  };
  const grip: Pose = { positionM: [0, 0, 0], rotation: qaxis([1, 0, 0], Math.PI / 2) };
  const walkIn: Beat = {
    needs: [
      { from: 0, to: 1, kind: "visible", memberId: "ava" },
      { from: 0, to: 1, kind: "lettering", memberId: "sign", text: "HELLO" },
    ],
    tracks: {
      ava: { poses: [{ at: 0.9, ...pose([0, 0, 0], 90) }], moves: [{ from: 0, to: 1, kind: "walk" }] },
      snake: { poses: [{ at: 1, ...pose([0.02, 0, -0.04], -90) }], moves: [{ from: 0, to: 1, kind: "walk" }] },
    },
    holds: [{ from: 0, to: 1, objectId: "key", holderId: "ava", hand: "right", offset: grip }],
  };
  const handover: Beat = {
    needs: [{ from: 0.2, to: 0.8, kind: "handover", objectId: "key", giverId: "ava", receiverId: "bo" }, { from: 0.6, to: 1, kind: "visible", memberId: "cake" }],
    tracks: {
      ava: { moves: [{ from: 0, to: 0.8, kind: "reach", hand: "right", targetId: "bo" }] },
      bo: { moves: [{ from: 0, to: 1, kind: "reach", hand: "left", targetId: "ava" }] },
      cake: { visibility: [{ at: 0.5, shown: true }] },
    },
    holds: [
      { from: 0, to: 0.5, objectId: "key", holderId: "ava", hand: "right", offset: grip },
      // No offset: Bo takes the key exactly as Ava holds it at the moment of the handover.
      { from: 0.5, to: 1, objectId: "key", holderId: "bo", hand: "left" },
    ],
  };
  const wave: Beat = {
    needs: [{ from: 0, to: 1, kind: "visible", memberId: "bo" }],
    tracks: { bo: { moves: [{ from: 0.1, to: 0.9, kind: "wave", hand: "right" }] } },
    holds: [{ from: 0, to: 1, objectId: "key", holderId: "ava", hand: "right", offset: grip }],
  };
  const scene: SceneV1 = {
    version: 1,
    storyboardMakeId: MAKE_ID(2),
    card: { widthM: 0.2, heightM: 0.14 },
    viewer: { distanceM: 0.45, elevationDeg: 35, azimuthDeg: 0, sweepDeg: 40, verticalFovDeg: 50, aspect: 0.6 },
    members,
    beats: { "shot-walk": walkIn, "shot-hand": handover, "shot-wave": wave },
  };
  // The storyboard was reordered: the wave now plays before the handover. Total 6.1 s, not a whole number of frames.
  const shots: ShotInput[] = [
    { id: "shot-walk", title: "Ava walks in", caption: "Ava carries the key to Bo.", durationS: 2, transition: "cut" },
    { id: "shot-wave", title: "Bo waves", caption: "Bo waves hello.", durationS: 1.6, transition: "fade" },
    { id: "shot-hand", title: "The handover", caption: "Ava gives Bo the key. A cake appears.", durationS: 2.5, transition: "cut" },
  ];
  const profiles = Object.fromEntries(Object.values(assets).map((a) => [a.profile.digest, a.profile]));
  return { scene, shots, input: build({ scene, shots, assets: profiles }), assets };
}
