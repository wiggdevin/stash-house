// @stash/scene: the pure Stash Stage scene model. No DOM, Node, three.js or Yjs imports (a test enforces this).
export * from "./types.ts";
export { LIMITS, SceneSchema, parseScene, referenceErrors, sceneBytes, type ParseResult } from "./schema.ts";
export { buildTimeline, locate, sampleTimes, FPS, type Timeline, type TimelineBeat, type TimelineResult } from "./timeline.ts";
export { evaluate, bake, clipSamplesOf, clipTime, jointGlobals, jointWorldPositions, timelineOf, diagnosticsOf, profileOf, rigOf, fitScale, solveTwoBone, EVAL_PROFILE, REACH_HEIGHT, type Baked, type BakedMember, type Diagnostics } from "./evaluate.ts";
export { detectRig, parseJointName, globals, type SkeletonInput, type SkeletonJointInput } from "./rig.ts";
export { fingerprint, makeInput, usedDigests } from "./revision.ts";
export { canonicalJson, hashJson, sha256 } from "./hash.ts";
export { applyOps, MAX_OPS_PER_BATCH, type ApplyResult, type EditOp, type MemberPatch } from "./ops.ts";
export { check, deltaE, CHECK_TOLERANCES, type CheckEvidence, type CheckOptions, type Rgb } from "./check.ts";
