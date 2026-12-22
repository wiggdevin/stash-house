// A lamp for joint sizes: base, stalk, a bulb on top and an arm to the side, each drawn as a box on its joint.
import { qaxis } from "../../src/math.ts";
import type { Quat } from "../../src/types.ts";
import { box, makeSkeletonGlb, type SkBox, type SkClip, type SkJoint, type SkRest } from "./animal.ts";

const I: Quat = [0, 0, 0, 1];
export const LAMP: SkJoint[] = [
  { name: "base", parent: null, pos: [0, 0, 0] },
  { name: "stalk", parent: "base", pos: [0, 0.2, 0] },
  { name: "bulb", parent: "stalk", pos: [0, 0.7, 0] },
  { name: "side", parent: "stalk", pos: [0.15, 0.5, 0] },
];
export const LAMP_BOXES: SkBox[] = [
  box("base", [-0.2, 0, -0.2], [0.2, 0.2, 0.2]),
  box("stalk", [-0.04, 0.2, -0.04], [0.04, 0.7, 0.04]),
  box("bulb", [-0.1, 0.7, -0.1], [0.1, 0.9, 0.1]),
  box("side", [0.15, 0.46, -0.03], [0.4, 0.54, 0.03]),
];
export const makeLampGlb = (clips: readonly SkClip[], rest: SkRest = {}, joints: readonly SkJoint[] = LAMP) => makeSkeletonGlb(joints, LAMP_BOXES, clips, [0.8, 0.7, 0.3], rest);

/** The bulb grows from nothing to one and a half times its size in 1 s, and holds there. */
export const GROW: SkClip = { name: "grow", channels: [{ node: "bulb", path: "scale", times: [0, 1], values: [0, 0, 0, 1.5, 1.5, 1.5] }] };
/** The stalk squashes to half its size and back: the clip loops. */
export const SQUASH: SkClip = { name: "squash", channels: [{ node: "stalk", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 0.5, 0.5, 0.5, 1, 1, 1] }] };
/** The stalk widens and flattens while the side arm turns 45 degrees under it: the arm is sheared. */
export const SPREAD: SkClip = { name: "spread", channels: [
  { node: "stalk", path: "scale", times: [0, 1], values: [1, 1, 1, 1.4, 0.6, 1.4] },
  { node: "side", path: "rotation", times: [0, 1], values: [...I, ...qaxis([0, 0, 1], Math.PI / 4)] },
] };
