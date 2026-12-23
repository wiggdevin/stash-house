// Stash Stage scene contracts. The canvas stores SceneV1 only; everything else is an input resolved at evaluation time
// or an output derived from it. Units: metres, Y up, +Z toward the viewer, origin at the card centre. Quaternions are xyzw.
// See architecture/stage.md for the rules these types carry.

export type Id = string;
export type Vec3 = readonly [number, number, number];
export type Quat = readonly [number, number, number, number];
/** Local time inside one beat, 0..1. */
export type UnitTime = number;
export type Span = { from: UnitTime; to: UnitTime };
export type Hand = "left" | "right";
export type Side = Hand;

export type Pose = { positionM: Vec3; rotation: Quat };
/**
 * A joint's local pose as a clip leaves it. `size` is the joint's own scale on each axis (x, y, z of its local frame),
 * in place of its rest scale; it is present only while a skeleton's clip changes a joint's size.
 */
export type JointPose = Pose & { size?: Vec3 };

export type AssetRef = { itemId: Id; digest: string };

export type Source =
  | { kind: "empty" }
  | { kind: "picture"; asset: AssetRef }
  | { kind: "model"; asset: AssetRef }
  | { kind: "text"; text: string; color: string };

export type Role = "character" | "prop" | "set" | "lettering";

export type Member = {
  name: string;
  role: Role;
  source: Source;
  heightM: number;
  /** Root pose at the start of the first beat. The root sits at the member's feet (bottom centre). */
  initial: Pose;
  shown: boolean;
};

export type PoseKey = Pose & { at: UnitTime };
export type VisibilityKey = { at: UnitTime; shown: boolean };

export type Move = Span & (
  | { kind: "idle" }
  | { kind: "walk" }
  | { kind: "wave"; hand: Hand }
  | { kind: "reach"; hand: Hand; targetId: Id }
  | { kind: "clip"; clipId: string }
);

export type Track = {
  poses?: readonly PoseKey[];
  visibility?: readonly VisibilityKey[];
  moves?: readonly Move[];
};

export type Hold = Span & {
  objectId: Id;
  holderId: Id;
  hand: Hand;
  /**
   * Object root pose relative to the calibrated hand socket, in metres. May be left out only when the hold takes the
   * object straight from another hand (it starts where another hold of the same object ends): the receiving offset is
   * then worked out from where the giver holds the object at that instant, so nothing jumps.
   */
  offset?: Pose;
};

export type NeedBody =
  | { kind: "visible"; memberId: Id; expectedDigest?: string }
  | { kind: "lettering"; memberId: Id; text: string }
  | { kind: "handover"; objectId: Id; giverId: Id; receiverId: Id }
  | { kind: "supported"; memberId: Id; support: { kind: "card" } | { kind: "member"; id: Id } }
  | { kind: "upright"; memberId: Id }
  | { kind: "distinguishable"; a: Id; b: Id };
export type Need = Span & NeedBody;

export type Contact = Span & { a: Id; b: Id };

export type Beat = {
  needs: readonly Need[];
  tracks: Readonly<Record<Id, Track>>;
  holds: readonly Hold[];
  allowedContacts?: readonly Contact[];
};

export type Viewer = {
  distanceM: number;
  elevationDeg: number;
  azimuthDeg: number;
  sweepDeg: number;
  verticalFovDeg: number;
  aspect: number;
};

export type SceneV1 = {
  version: 1;
  storyboardMakeId: Id;
  card: { widthM: number; heightM: number; art?: AssetRef };
  viewer: Viewer;
  members: Readonly<Record<Id, Member>>;
  /** Keyed by storyboard frame (shot) id. Beats whose shot is gone are kept (orphans) and ignored by evaluation. */
  beats: Readonly<Record<Id, Beat>>;
};

// ---- Inputs resolved at evaluation time -------------------------------------------------------------------------

export type ShotInput = {
  id: Id;
  title: string;
  caption: string;
  durationS: number;
  /** Film metadata only. AR beats never overlap; a fade is played as a cut. */
  transition: "cut" | "fade";
};

/** One skeleton joint in model space (model units). Root joints carry every non-joint ancestor transform folded in. */
export type Joint = {
  name: string;
  parent: number | null;
  restLocal: Pose;
  /** Uniform local scale. Non-uniform or negative scale is refused at detection. */
  scale: number;
  inverseBind: readonly number[];
};

export type Limb = { upper: number; lower: number; end: number; bendHint: Vec3 };

/** A calibrated humanoid: "Ready to animate". Model units, model axes. */
export type HumanoidRig = {
  joints: readonly Joint[];
  pelvis: number;
  arms: Record<Hand, Limb>;
  legs: Record<Side, Limb>;
  /**
   * Grip point and orientation for each hand. Parent: the hand (end) joint, but not its own axes: a canonical forearm
   * frame at the hand joint, +Y from the hand toward the elbow, +X = bend × Y (bend: the elbow's offset from the
   * shoulder–hand line, the rig's bendHint when the arm is straight), +Z = X × Y. Position in model units, scaled by
   * the hand joint's accumulated scale; the evaluator then applies the fit scale and the member's world pose.
   */
  handSockets: Record<Hand, Pose>;
  /** Comfortable walk cycle (two steps) and the longest cycle the legs allow, model units. */
  stride: number;
  maxStride: number;
  /** How the rig was identified, for the person and for debugging. */
  scheme: string;
  notes: readonly string[];
};

/**
 * A skeleton the stage understands but cannot calibrate as a two-legged figure (an animal, a creature, a machine):
 * every joint has one parent joint or none, a uniform positive scale and a working bind matrix, and the joint names
 * are unique. Such a skeleton can play its own clips; it cannot walk, wave, reach or hold. Model units, model axes.
 */
export type Skeleton = {
  joints: readonly Joint[];
  /**
   * The joint whose sideways travel a clip loses (as a figure's pelvis does): `skeletonAnchor(joints, unweighted)`,
   * the first joint below the root where weighted branches split, ignoring branches that move no part of the mesh.
   */
  anchor: number;
  /** Joints no vertex follows, ascending; omitted when every joint moves the mesh. Kept so the anchor can be checked. */
  unweighted?: readonly number[];
};

export type RigStatus =
  | { status: "none" }
  /** `skeleton` is present only when the skeleton itself is understood (see Skeleton); `reasons` say why it is not "ready". */
  | { status: "detected"; reasons: readonly string[]; jointCount: number; skeleton?: Skeleton }
  | { status: "ready"; rig: HumanoidRig };

/** Why a clip in the file cannot play. Every clip the file has is either in `clipIds` or here. */
export type RefusedClip = { id: string; reason: string };

export type AssetProfile = {
  digest: string;
  /** Model-space transform (model units) that puts the asset's bottom centre at the origin, facing +Z. Applied before the fit scale. */
  modelToMember: Pose;
  /** Height in model units; fit scale = member.heightM / nativeHeight. */
  nativeHeight: number;
  /** Bounds after modelToMember, model units. */
  bounds: { min: Vec3; max: Vec3 };
  /**
   * Lowest points of the rest-pose geometry. Space: the member frame (after modelToMember: bottom centre at the
   * origin, +Y up, +Z facing), model units, parent: the member root, not a joint. Metres in the member frame =
   * point × fit scale; world = the member's root pose applied to that.
   */
  supportPoints: readonly Vec3[];
  /** Calibrated up axis after modelToMember. Absent means unknown: upright checks stay unverified. */
  up?: Vec3;
  rig: RigStatus;
  /**
   * Clips that play, with usable sampled motion (see AssetMotion). A clip plays on a "ready" figure or on a
   * "detected" model that carries an understood `skeleton`; walk, wave and reach still need "ready".
   */
  clipIds: readonly string[];
  /** The file's other clips and why each cannot play, in file order. Left out when there are none. */
  refusedClips?: readonly RefusedClip[];
  triangles: number;
};

/**
 * One joint's samples in a clip. Same space as Joint.restLocal: relative to the parent rig joint (non-joint
 * ancestors folded in), model units. Rotation xyzw, 4 numbers per sample; translation 3 per sample. A missing
 * channel keeps the rest value. `scale` (3 per sample, never negative) is the joint's size on each of its own axes, in
 * place of Joint.scale; only a skeleton's own clip carries it (a calibrated figure ignores scale keys).
 */
export type ClipJoint = { joint: string; rotation?: readonly number[]; translation?: readonly number[]; scale?: readonly number[]; steps?: ClipStepChannels };

/**
 * A channel the file keys as STEP holds each key's value until the next key's own time, which 24 fps samples cannot
 * say (a key between two samples would be joined to them by a line). Such a channel keeps its keys as well: `at` in
 * seconds after the clip's first key (increasing, within the clip), `values` per key in the samples' own form (4 per
 * key for a rotation, 3 otherwise). The evaluator plays these keys in place of the channel's samples. Present only for
 * channels the file keys as STEP, so a clip without one is stored as before.
 */
export type ClipSteps = { at: readonly number[]; values: readonly number[] };
export type ClipStepChannels = { rotation?: ClipSteps; translation?: ClipSteps; scale?: ClipSteps };

/**
 * An imported clip, sampled once at intake at a fixed 24 fps: sample k is at min(k / fps, durationS) after the
 * clip's first key. `loops` is true when the first and last poses match (rotations within 1°, joint offsets within
 * 1% of the model height; root and pelvis travel is compared by pelvis height only, since the stage drops the
 * sideways travel and keeps the height).
 */
export type ClipSamples = {
  id: string;
  fps: number;
  frames: number;
  durationS: number;
  loops: boolean;
  joints: readonly ClipJoint[];
};

/** Sampled motion bound to one asset digest. Evaluation input beside the profile; never stored in the scene. */
export type AssetMotion = { digest: string; clips: readonly ClipSamples[] };

declare const SNAPSHOT: unique symbol;
/**
 * The only thing evaluate, check and export accept, made by buildSnapshot: validated, normalised (times on the 1e-6
 * grid, numbers on the 1e-9 grid), external references resolved, motion checked and the revision computed. Deeply
 * frozen and never shared with the caller's objects.
 */
export type Snapshot = {
  readonly scene: SceneV1;
  readonly shots: readonly ShotInput[];
  /** Profiles of the assets the scene uses, by digest. Unused profiles are dropped. */
  readonly assets: Readonly<Record<string, AssetProfile>>;
  /** Clip samples by asset digest, for used assets only. Part of the revision. */
  readonly motion: Readonly<Record<string, AssetMotion>>;
  /**
   * Every valid profile and motion the snapshot was given (or inherited through an edit), used or not; invalid unused
   * entries are left out. Not part of the revision.
   * Edits carry it forward, so removing the last member of an asset and undoing restores the same revision.
   */
  readonly catalog: { readonly assets: Readonly<Record<string, AssetProfile>>; readonly motion: Readonly<Record<string, AssetMotion>> };
  readonly revision: string;
  /** The stored form of the scene: store exactly these bytes. */
  readonly sceneJson: string;
  readonly sceneBytes: number;
  readonly [SNAPSHOT]: true;
};

// ---- Outputs -----------------------------------------------------------------------------------------------------

export type EvaluatedMember = {
  /** Root world pose (feet centre). */
  world: Pose;
  shown: boolean;
  /** Fit scale from model units to metres; 1 for members without a model. */
  scale: number;
  /** Per-joint local pose relative to the parent joint, model units, same frame as Joint.restLocal; with a size where a clip changes it. */
  jointLocal?: readonly JointPose[];
  /** World pose of each calibrated hand socket. */
  hands?: Record<Hand, Pose>;
  heldBy?: Id;
};

export type EvaluatedFrame = {
  timeS: number;
  shotId: Id;
  members: Readonly<Record<Id, EvaluatedMember>>;
};

export type Confidence = "confirmed" | "possible" | "unverified";

export type SceneIssue = {
  id: string;
  revision: string;
  rule: string;
  severity: "error" | "warning" | "info";
  confidence: Confidence;
  memberIds: readonly Id[];
  shotId: Id | null;
  startS: number;
  endS: number;
  message: string;
  /**
   * Present only when it was tried: applying it to this revision removes no shot's checks and adds no new error or
   * warning anywhere in the show. Apply with the issue's revision as the expected revision.
   */
  fix?: readonly import("./ops.ts").EditOp[];
};

/** What check() returns, clean or not. Exports and the page refuse a report whose revision is not the stage's. */
export type CheckReport = { revision: string; issues: readonly SceneIssue[] };
