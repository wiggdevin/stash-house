// A small scene with nothing wrong in it, the base that each fault test breaks in one way.
import type { AssetProfile, Beat, Member, SceneV1, ShotInput, Snapshot } from "../../src/types.ts";
import { build, MAKE_ID } from "./build.ts";
import { pose, proofAssets } from "./proof.ts";

export type Clean = { scene: SceneV1; shots: ShotInput[]; profiles: Record<string, AssetProfile>; assets: ReturnType<typeof proofAssets>; input: Snapshot };

const model = (itemId: string, digest: string) => ({ kind: "model" as const, asset: { itemId, digest } });

export function cleanScene(assets = proofAssets()): Clean {
  const members: Record<string, Member> = {
    ava: { name: "Ava", role: "character", source: model("item-ava", assets.ava.profile.digest), heightM: 0.08, initial: pose([-0.06, 0, 0], 90), shown: true },
    bo: { name: "Bo", role: "character", source: model("item-bo", assets.bo.profile.digest), heightM: 0.075, initial: pose([0.06, 0, 0], -90), shown: true },
    cake: { name: "the cake", role: "prop", source: model("item-cake", assets.cake.profile.digest), heightM: 0.02, initial: pose([0, 0, 0.04]), shown: true },
    sign: { name: "the sign", role: "lettering", source: { kind: "text", text: "HELLO", color: "#ffcc00" }, heightM: 0.014, initial: pose([0, 0.06, -0.05]), shown: true },
  };
  const walk: Beat = {
    needs: [
      { from: 0, to: 1, kind: "visible", memberId: "ava" },
      { from: 0, to: 1, kind: "visible", memberId: "bo", expectedDigest: assets.bo.profile.digest },
      { from: 0, to: 1, kind: "lettering", memberId: "sign", text: "HELLO" },
      { from: 0, to: 1, kind: "distinguishable", a: "ava", b: "bo" },
      { from: 0, to: 1, kind: "supported", memberId: "cake", support: { kind: "card" } },
    ],
    tracks: { ava: { poses: [{ at: 1, ...pose([-0.035, 0, 0], 90) }], moves: [{ from: 0, to: 1, kind: "walk" }] } },
    holds: [],
  };
  const wave: Beat = {
    needs: [{ from: 0, to: 1, kind: "visible", memberId: "bo" }, { from: 0, to: 1, kind: "visible", memberId: "cake" }],
    tracks: { bo: { moves: [{ from: 0.1, to: 0.9, kind: "wave", hand: "right" }] } },
    holds: [],
  };
  const scene: SceneV1 = {
    version: 1,
    storyboardMakeId: MAKE_ID(1),
    card: { widthM: 0.2, heightM: 0.14 },
    viewer: { distanceM: 0.45, elevationDeg: 35, azimuthDeg: 0, sweepDeg: 40, verticalFovDeg: 50, aspect: 0.6 },
    members,
    beats: { "shot-a": walk, "shot-b": wave },
  };
  const shots: ShotInput[] = [
    { id: "shot-a", title: "Ava walks", caption: "Ava walks toward Bo.", durationS: 2, transition: "cut" },
    { id: "shot-b", title: "Bo waves", caption: "Bo waves.", durationS: 1.5, transition: "cut" },
  ];
  const profiles = Object.fromEntries(Object.values(assets).map((a) => [a.profile.digest, a.profile]));
  return { scene, shots, profiles, assets, input: build({ scene, shots, assets: profiles }) };
}

/** Rebuild the snapshot after editing a deep copy of the clean scene. */
export function variant(edit: (s: SceneV1, shots: ShotInput[], profiles: Record<string, AssetProfile>) => void, base = cleanScene()): Snapshot {
  const scene = structuredClone(base.scene) as SceneV1, shots = structuredClone(base.shots), profiles = structuredClone(base.profiles);
  edit(scene, shots, profiles);
  return build({ scene, shots, assets: profiles });
}
