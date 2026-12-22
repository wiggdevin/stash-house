// @stash/scene: the pure Stash Stage scene model. No DOM, Node, three.js or Yjs imports (a test enforces this).
export * from "./types.ts";
export { EXTERNAL_IDS, LIMITS, SceneSchema, parseScene, referenceErrors, sceneBytes, serializeScene, type ParseResult } from "./schema.ts";
export { assertSnapshot, buildSnapshot, isSnapshot, type SnapshotResult, type SnapshotSource } from "./snapshot.ts";
export { buildTimeline, locate, sampleTimes, FPS, type Timeline, type TimelineBeat, type TimelineResult } from "./timeline.ts";
export { evaluate, bake, footSlideM, clipSamplesOf, clipTime, jointGlobals, jointWorldPositions, timelineOf, profileOf, rigOf, skeletonOf, fitScale, solveTwoBone, EVAL_PROFILE, REACH_HEIGHT, type Baked, type BakedMember, type Diagnostics, type Edge } from "./evaluate.ts";
export { detectRig, parseJointName, globals, jointMatrices, skeletonAnchor, type SizeFloor, type SkeletonInput, type SkeletonJointInput } from "./rig.ts";
export { fingerprint, usedDigests } from "./revision.ts";
export { clipJoints } from "./assets.ts";
export { canonicalJson, hashJson, quantizeUnit, sha256 } from "./hash.ts";
export { applyOps, MAX_OPS_PER_BATCH, type ApplyResult, type EditOp, type MemberPatch } from "./ops.ts";
export { check, deltaE, CHECK_TOLERANCES, type CheckEvidence, type CheckOptions, type Observation, type Rgb } from "./check.ts";
