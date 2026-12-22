// A figure with real multi-key clips, generated in code: a centimetre rig (Armature scale 0.01, as many exporters
// write), one held clip with hip travel, one looping clip with CUBICSPLINE and STEP channels, one single-key clip.
import { inspectGlb } from "../../src/glb/index.ts";
import { qaxis } from "../../src/math.ts";
import type { AssetMotion, AssetProfile, Beat, Member, Quat, SceneV1, ShotInput, Snapshot } from "../../src/types.ts";
import { build, MAKE_ID } from "./build.ts";
import { makeFigureGlb, makePropGlb, type ClipDef, type FigureOptions } from "./glb-writer.ts";
import { pose } from "./proof.ts";

const deg = (d: number) => (d * Math.PI) / 180;
export const RAISE_DEG = [0, 45, 90];
export const SWAY_DEG = 20;
export const HEAD_DEG = 30;
export const raiseQ = (d: number): Quat => qaxis([0, 0, 1], -deg(d));
export const swayQ = (d: number): Quat => qaxis([1, 0, 0], deg(d));
export const headQ = (d: number): Quat => qaxis([0, 1, 0], deg(d));
const I: Quat = [0, 0, 0, 1];

export const FIGURE_CLIPS: ClipDef[] = [
  {
    // 1 s: the right arm rises 0° → 45° → 90° and the hips travel 0.6 model units sideways with a dip; it does not loop.
    name: "raise",
    channels: [
      { joint: "R.upper", path: "rotation", times: [0, 0.5, 1], values: RAISE_DEG.flatMap((d) => [...raiseQ(d)]) },
      { joint: "hips", path: "translation", times: [0, 0.5, 1], values: [0, 95, 0, 30, 90, 0, 60, 95, 0] },
    ],
  },
  {
    // 1 s and loops: the spine sways forward and back (CUBICSPLINE, flat tangents) and the head snaps (STEP).
    name: "sway",
    channels: [
      { joint: "spine", path: "rotation", interpolation: "CUBICSPLINE", times: [0, 0.5, 1], values: [I, swayQ(SWAY_DEG), I].flatMap((q) => [0, 0, 0, 0, ...q, 0, 0, 0, 0]) },
      { joint: "head", path: "rotation", interpolation: "STEP", times: [0, 0.5, 1], values: [I, headQ(HEAD_DEG), I].flatMap((q) => [...q]) },
    ],
  },
  { name: "still", channels: [{ joint: "head", path: "rotation", times: [0], values: [...I] }] },
];

export function clipFigure(clips: ClipDef[] = FIGURE_CLIPS) {
  const bytes = makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.7, 0.4], unitScale: 0.01, clips });
  const r = inspectGlb(bytes);
  if (!r.ok) throw new Error(r.errors.join("; "));
  return { bytes, ...r };
}

export function clipScene(withMotion = true, clips: ClipDef[] = FIGURE_CLIPS) {
  const fig = clipFigure(clips);
  const cupBytes = makePropGlb([0.3, 0.5, 0.3], [0.9, 0.2, 0.2], false);
  const cupR = inspectGlb(cupBytes);
  if (!cupR.ok) throw new Error(cupR.errors.join("; "));
  const members: Record<string, Member> = {
    fig: { name: "Fig", role: "character", source: { kind: "model", asset: { itemId: "item-fig", digest: fig.profile.digest } }, heightM: 0.08, initial: pose([0, 0, 0]), shown: true },
    cup: { name: "the cup", role: "prop", source: { kind: "model", asset: { itemId: "item-cup", digest: cupR.profile.digest } }, heightM: 0.012, initial: pose([0.03, 0, 0.03]), shown: true },
  };
  const raise: Beat = {
    needs: [{ from: 0, to: 1, kind: "visible", memberId: "fig" }],
    tracks: { fig: { moves: [{ from: 0, to: 1, kind: "clip", clipId: "raise" }] } },
    holds: [{ from: 0, to: 1, objectId: "cup", holderId: "fig", hand: "right", offset: pose([0, 0, 0]) }],
  };
  const sway: Beat = {
    needs: [{ from: 0, to: 1, kind: "visible", memberId: "fig" }],
    tracks: { fig: { moves: [{ from: 0, to: 1, kind: "clip", clipId: "sway" }] } },
    holds: [],
  };
  const scene: SceneV1 = {
    version: 1,
    storyboardMakeId: MAKE_ID(3),
    card: { widthM: 0.127, heightM: 0.178 },
    viewer: { distanceM: 0.45, elevationDeg: 35, azimuthDeg: 0, sweepDeg: 40, verticalFovDeg: 50, aspect: 0.6 },
    members,
    beats: { "shot-raise": raise, "shot-sway": sway },
  };
  const shots: ShotInput[] = [
    // 2 s for a 1 s clip that does not loop: the second second holds the end pose.
    { id: "shot-raise", title: "Fig raises the cup", caption: "Fig lifts the cup high.", durationS: 2, transition: "cut" },
    // 2.5 s for a 1 s loop: two and a half cycles.
    { id: "shot-sway", title: "Fig sways", caption: "Fig sways to the music.", durationS: 2.5, transition: "cut" },
  ];
  const assets: Record<string, AssetProfile> = { [fig.profile.digest]: fig.profile, [cupR.profile.digest]: cupR.profile };
  const motion: Record<string, AssetMotion> = withMotion ? { [fig.profile.digest]: fig.motion } : {};
  const input: Snapshot = build({ scene, shots, assets, motion });
  return { input, scene, shots, assets, motion, fig, cup: { bytes: cupBytes, profile: cupR.profile } };
}

/**
 * A cast of `figures` figures of `joints` joints each (a 23-joint body and a chain above the head), all playing one
 * looping clip that turns every joint, for `seconds` seconds: the motion data an export has to carry.
 */
export function castScene(figures: number, joints: number, seconds: number, figure: Partial<FigureOptions> = {}) {
  const extra = joints - 23;
  const keys = ["hips", "spine", "chest", "neck", "head", ...["L", "R"].flatMap((s) => ["clav", "upper", "lower", "hand", "tip", "thigh", "shin", "foot", "toe"].map((k) => `${s}.${k}`)), ...Array.from({ length: extra }, (_, i) => `x${i}`)];
  const wave: ClipDef = { name: "wave", channels: keys.map((joint, i) => ({ joint, path: "rotation", times: [0, 0.37, 0.71, 1], values: [I, swayQ(3 + (i % 7)), headQ(-2 - (i % 5)), I].flatMap((q) => [...q]) })) };
  const bytes = makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.7, 0.4], extraJoints: extra, clips: [wave], ...figure });
  const r = inspectGlb(bytes);
  if (!r.ok) throw new Error(r.errors.join("; "));
  if (r.profile.rig.status !== "ready" || r.profile.rig.rig.joints.length !== joints + (figure.tinyLeaf ? 1 : 0)) throw new Error(`the cast figure is not ready with ${joints} joints`);
  const members: Record<string, Member> = {};
  for (let f = 0; f < figures; f++) members[`f${f}`] = { name: `F${f}`, role: "character", source: { kind: "model", asset: { itemId: "item-fig", digest: r.profile.digest } }, heightM: 0.05, initial: pose([(f - figures / 2) * 0.02, 0, 0]), shown: true };
  const shotS = Math.min(15, seconds), shots: ShotInput[] = [];
  for (let t = 0, i = 0; t < seconds - 1e-9; t += shotS, i++) shots.push({ id: `shot-${i}`, title: `Shot ${i}`, caption: "The cast waves.", durationS: Math.min(shotS, seconds - t), transition: "cut" });
  const beats: Record<string, Beat> = Object.fromEntries(shots.map((s) => [s.id, { needs: [], holds: [], tracks: Object.fromEntries(Object.keys(members).map((id) => [id, { moves: [{ from: 0, to: 1, kind: "clip" as const, clipId: "wave" }] }])) }]));
  const scene: SceneV1 = {
    version: 1,
    storyboardMakeId: MAKE_ID(4),
    card: { widthM: 0.127, heightM: 0.178 },
    viewer: { distanceM: 0.45, elevationDeg: 35, azimuthDeg: 0, sweepDeg: 40, verticalFovDeg: 50, aspect: 0.6 },
    members,
    beats,
  };
  const input: Snapshot = build({ scene, shots, assets: { [r.profile.digest]: r.profile }, motion: { [r.profile.digest]: r.motion } });
  return { input, bytes, digest: r.profile.digest };
}
