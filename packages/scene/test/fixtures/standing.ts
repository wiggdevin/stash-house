// A plain figure standing on its root joint (the root at its feet), about 1.75 units tall, and size clips for it: the
// whole figure growing from nothing, and a box on its foot that dips just under the floor and back.
import { box, makeSkeletonGlb, type SkBox, type SkClip, type SkJoint } from "./animal.ts";

export const STANDING: SkJoint[] = [
  { name: "root", parent: null, pos: [0, 0, 0] },
  { name: "body", parent: "root", pos: [0, 0.9, 0] },
  { name: "head", parent: "body", pos: [0, 1.5, 0] },
  { name: "armL", parent: "body", pos: [0.25, 1.4, 0] },
  { name: "armR", parent: "body", pos: [-0.25, 1.4, 0] },
];
/** Boxes in model space: legs, body, head, and arms hanging from the shoulders. */
export const STANDING_BOXES: SkBox[] = [
  box("root", [-0.2, 0, -0.1], [0.2, 0.9, 0.1]),
  box("body", [-0.22, 0.9, -0.12], [0.22, 1.5, 0.12]),
  box("head", [-0.12, 1.5, -0.12], [0.12, 1.75, 0.12]),
  box("armL", [0.25, 0.8, -0.05], [0.35, 1.4, 0.05]),
  box("armR", [-0.35, 0.8, -0.05], [-0.25, 1.4, 0.05]),
];
/** Nothing for the first half (past the stage's blend in from rest), then grown to full size about the feet. */
export const POP: SkClip = { name: "pop", channels: [{ node: "root", path: "scale", times: [0, 0.5, 1], values: [0, 0, 0, 0, 0, 0, 1, 1, 1] }] };
export const makeStandingGlb = (clips: readonly SkClip[] = [POP]) => makeSkeletonGlb(STANDING, STANDING_BOXES, clips, [0.6, 0.6, 0.6]);

/** One box on its foot joint, 1 tall, sized to 0.000499 (just under the floor) at the middle and back. */
export const DIP: SkClip = { name: "dip", channels: [{ node: "solo", path: "scale", times: [0, 0.5, 1], values: [1, 1, 1, 0.000499, 0.000499, 0.000499, 1, 1, 1] }] };
export const makeFootBoxGlb = () => makeSkeletonGlb([{ name: "solo", parent: null, pos: [0, 0, 0] }], [box("solo", [-0.1, 0, -0.1], [0.1, 1, 0.1])], [DIP], [0.6, 0.6, 0.6]);
/** The same dip on a box held high above its joint (1 to 1.4): the whole floor would be charged 1.4 / 0.4 times its height. */
export const makeHighBoxGlb = () => makeSkeletonGlb([{ name: "solo", parent: null, pos: [0, 0, 0] }], [box("solo", [-0.05, 1, -0.05], [0.05, 1.4, 0.05])], [DIP], [0.6, 0.6, 0.6]);
