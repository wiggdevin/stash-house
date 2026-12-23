// The only evaluator. Viewport, checks, stills, animatic and export all call evaluate(); bake() samples it.
// evaluate is random access: inherited poses, releases and gait phase are derived by looking back, never by playing.
import { sampleRun, type Run } from "./interp.ts";
import { add, clamp, qangle, cross, dot, len, lerp, norm, poseApply, poseInv, poseMul, qconj, qfromTo, qmul, qnorm, qrot, quatFromRot, scale, slerp, smoothstep, sub } from "./math.ts";
import { clipJoints } from "./assets.ts";
import { globals, hasSize, jointPositions, topoOrder, type Global } from "./rig.ts";
import { inPlace, skeletonFrame, type SkeletonFrame } from "./skeleton.ts";
import { buildTimeline, locate, passed, sampleTimes, tickIn, tickOf, FPS, TICK_RATE, type Timeline, type TimelineBeat } from "./timeline.ts";
import type { AssetProfile, ClipSamples, ClipStepChannels, ClipSteps, EvaluatedFrame, EvaluatedMember, Hand, Hold, HumanoidRig, Id, Joint, JointPose, Member, Move, Pose, Quat, Snapshot, Vec3 } from "./types.ts";
import { assertSnapshot, deepFreeze } from "./snapshot.ts";

export { EVAL_PROFILE } from "./revision.ts";
const HANDS: readonly Hand[] = ["left", "right"];
/** Blend time for move, clip and carry edges, shortened to a third of shorter spans. */
const RAMP_S = 0.15;
/** People hand things over at this fraction of the shorter one's height. */
export const REACH_HEIGHT = 0.6;
const STANCE = 0.6;
const MIN_CADENCE_HZ = 0.7;
export const MAX_CADENCE_HZ = 2.2;

// ---- Context (per input object; inputs are immutable) ------------------------------------------------------------

type RestData = {
  rig: HumanoidRig;
  order: number[];
  model: Global[];
  /** Model-space joint positions mapped to member axes (still model units). */
  armLen: Record<Hand, number>;
  legLen: Record<Hand, number>;
};

/** A skeleton that plays only its own clips (not a calibrated figure): its joints, their order and its anchor. */
type SkeletonRest = { joints: readonly Joint[]; order: number[]; anchor: number; model: Global[]; frame: SkeletonFrame };

export type Ctx = {
  input: Snapshot;
  tl: Timeline;
  rest: Map<Id, RestData | null>;
  skeletons: Map<Id, SkeletonRest | null>;
  start: Map<string, Pose>;
  startShown: Map<string, boolean>;
  full: Map<string, EvaluatedMember>;
  walks: Map<string, WalkTable>;
  clips: Map<string, { cs: ClipSamples; joints: { j: number; rot?: readonly number[]; pos?: readonly number[]; size?: readonly number[]; steps?: ClipStepChannels }[] } | null>;
  visiting: Set<string>;
  offsets: Map<Hold, Pose>;
  /** Show time at the start of each beat, not counting blank shots (they hold still). */
  activeStart: number[];
  diagnostics: Diagnostics;
};

/** Facts the evaluator learns while solving, read by checks. */
export type Diagnostics = {
  /** The distance a fully blended reach leaves between the grip and its goal, when over 2% of the member's height. */
  reachShortM: Map<string, { memberId: Id; hand: Hand; shotIndex: number; from: number; u: number; shortM: number; kind: "far" | "near" }>;
  fastWalk: Map<string, { memberId: Id; shotIndex: number; u: number; cadenceHz: number }>;
};

const ctxs = new WeakMap<Snapshot, Ctx>();
/** A context of its own: nothing learned in it is shared. Checks use one each, so earlier seeking never changes a report. */
export function newContext(input: Snapshot): Ctx {
  assertSnapshot(input);
  const r = buildTimeline(input.scene, input.shots);
  if (!r.ok) throw new Error(`timeline: ${r.errors.join("; ")}`);
  const activeStart: number[] = [];
  let t = 0;
  for (const b of r.timeline.beats) { activeStart.push(t); if (b.beat || b.index === 0) t += b.durationS; }
  // Frozen: the cached timeline is shared by every evaluation of this snapshot and must not drift from its revision.
  return { input, tl: deepFreeze(r.timeline), rest: new Map(), skeletons: new Map(), start: new Map(), startShown: new Map(), full: new Map(), walks: new Map(), clips: new Map(), visiting: new Set(), offsets: new Map(), activeStart, diagnostics: { reachShortM: new Map(), fastWalk: new Map() } };
}
/** The shared context for a snapshot, used by evaluate and bake. Snapshots are immutable, so its cache stays valid. */
export function context(input: Snapshot): Ctx {
  assertSnapshot(input);
  let c = ctxs.get(input);
  if (!c) { c = newContext(input); ctxs.set(input, c); }
  return c;
}
export const timelineOf = (input: Snapshot): Timeline => context(input).tl;

export function profileOf(input: Snapshot, memberId: Id): AssetProfile | undefined {
  const m = input.scene.members[memberId];
  if (!m || m.source.kind !== "model") return undefined;
  return input.assets[m.source.asset.digest];
}
export function fitScale(input: Snapshot, memberId: Id): number {
  const m = input.scene.members[memberId], p = profileOf(input, memberId);
  return m && p && p.nativeHeight > 0 ? m.heightM / p.nativeHeight : 1;
}
export function rigOf(input: Snapshot, memberId: Id): HumanoidRig | undefined {
  const p = profileOf(input, memberId);
  return p?.rig.status === "ready" ? p.rig.rig : undefined;
}

/**
 * The joints a member poses: a calibrated figure's, or a skeleton that can play its own clips. Undefined for models
 * without either (and for everything that is not a model). Only these members carry `jointLocal`.
 */
export function skeletonOf(input: Snapshot, memberId: Id): { joints: readonly Joint[] } | undefined {
  const p = profileOf(input, memberId);
  if (!p) return undefined;
  const joints = clipJoints(p);
  return joints ? { joints } : undefined;
}

function skeletonRestOf(c: Ctx, id: Id): SkeletonRest | null {
  if (c.skeletons.has(id)) return c.skeletons.get(id)!;
  const p = profileOf(c.input, id);
  let r: SkeletonRest | null = null;
  if (p?.rig.status === "detected" && p.rig.skeleton) {
    const { joints, anchor } = p.rig.skeleton, frame = skeletonFrame(joints, anchor, p.modelToMember.rotation);
    if (frame) r = { joints, order: [...frame.order], anchor, model: [...frame.rest], frame };
  }
  c.skeletons.set(id, r);
  return r;
}

function restOf(c: Ctx, id: Id): RestData | null {
  if (c.rest.has(id)) return c.rest.get(id)!;
  const rig = rigOf(c.input, id);
  let r: RestData | null = null;
  if (rig) {
    const order = topoOrder(rig.joints.map((j) => j.parent));
    if (order) {
      const model = globals(rig.joints, undefined, order);
      const seg = (a: number, b: number) => len(sub(model[a]!.pos, model[b]!.pos));
      const limbLen = (l: { upper: number; lower: number; end: number }) => seg(l.upper, l.lower) + seg(l.lower, l.end);
      r = { rig, order, model, armLen: { left: limbLen(rig.arms.left), right: limbLen(rig.arms.right) }, legLen: { left: limbLen(rig.legs.left), right: limbLen(rig.legs.right) } };
    }
  }
  c.rest.set(id, r);
  return r;
}

// ---- Clips -------------------------------------------------------------------------------------------------------

/**
 * The sampled clip a clip move plays, or undefined when it cannot play: the member has no calibrated rig, the profile
 * does not list the clip, or no samples were passed for the asset. Checks report that; the evaluator keeps the rest pose.
 */
export function clipSamplesOf(input: Snapshot, memberId: Id, clipId: string): ClipSamples | undefined {
  const prof = profileOf(input, memberId);
  if (!prof || !clipJoints(prof) || !prof.clipIds.includes(clipId)) return undefined;
  return input.motion[prof.digest]?.clips.find((c) => c.id === clipId);
}

function clipOf(c: Ctx, id: Id, rig: { joints: readonly Joint[] }, clipId: string) {
  const prof = profileOf(c.input, id)!;
  const key = `${prof.digest}|${clipId}`;
  if (!c.clips.has(key)) {
    const cs = clipSamplesOf(c.input, id, clipId);
    const byName = new Map(rig.joints.map((j, k) => [j.name, k]));
    c.clips.set(key, cs ? { cs, joints: cs.joints.flatMap((cj) => (byName.has(cj.joint) ? [{ j: byName.get(cj.joint)!, rot: cj.rotation, pos: cj.translation, size: cj.scale, ...(cj.steps ? { steps: cj.steps } : {}) }] : [])) } : null);
  }
  return c.clips.get(key)!;
}

/**
 * Where a clip is at tick `now` for a move that started at tick `start`: which pass of it (0 unless it loops), the
 * pass's own ticks so far (`local`) and the clip time in that pass, at its natural speed, holding the end when it does
 * not loop. Pass n starts round(n * duration) ticks after the move, worked out once here and in jumpsIn alike. At the
 * tick a loop repeats, the "in" side is the start of the next pass and the "out" side the end of the last.
 */
function clipAt(cs: ClipSamples, start: number, now: number, side: Edge): { pass: number; local: number; t: number } {
  const e = Math.max(0, now - start);
  if (!(cs.durationS > 0)) return { pass: 0, local: e, t: 0 };
  if (!cs.loops) return { pass: 0, local: e, t: Math.min(e / TICK_RATE, cs.durationS) };
  const d = cs.durationS * TICK_RATE;
  let n = Math.floor(e / d);
  while (n > 0 && Math.round(n * d) > e) n--;
  while (Math.round((n + 1) * d) <= e) n++;
  const p = Math.round(n * d);
  if (n >= 1 && p === e && side === "out") return { pass: n - 1, local: Math.round(d), t: cs.durationS };
  return { pass: n, local: e - p, t: Math.min((e - p) / TICK_RATE, cs.durationS) };
}

/**
 * Clip time for a move that started `elapsedS` ago: natural speed, repeating when the clip loops, else holding the end.
 * At the instant a loop repeats, the "in" side is the start of the next pass and the "out" side the end of the last.
 */
export function clipTime(cs: ClipSamples, elapsedS: number, side: Edge = "in"): number {
  return clipAt(cs, 0, Math.max(0, Math.round(elapsedS * TICK_RATE)), side).t;
}

/** The value of a STEP channel: the last key whose tick is reached at the pass's own tick `local` on this side. */
function stepAt(s: ClipSteps, n: number, local: number, side: Edge): number[] {
  let k = 0;
  for (let i = 1; i < s.at.length; i++) if (passed(tickOf(s.at[i]!), local, side)) k = i; else break;
  return s.values.slice(n * k, n * k + n) as number[];
}

/**
 * Joint-local poses (rig joint index → pose) of a clip at clip time t, between its 24 fps samples. A channel the file
 * keys as STEP holds each key until the key's own time instead ("out": until just before it).
 */
function clipPose(rig: { joints: readonly Joint[] }, clip: NonNullable<ReturnType<typeof clipOf>>, start: number, now: number, side: Edge = "in"): [number, JointPose][] {
  const { cs } = clip;
  const { local, t } = clipAt(cs, start, now, side);
  const at = (k: number) => Math.min(k / cs.fps, cs.durationS);
  const k = Math.min(Math.floor(t * cs.fps + 1e-9), cs.frames - 1), k1 = Math.min(k + 1, cs.frames - 1);
  const span = at(k1) - at(k), f = span > 1e-12 ? clamp((t - at(k)) / span, 0, 1) : 0;
  const q = (a: readonly number[], i: number): Quat => [a[4 * i]!, a[4 * i + 1]!, a[4 * i + 2]!, a[4 * i + 3]!];
  const v = (a: readonly number[], i: number): Vec3 => [a[3 * i]!, a[3 * i + 1]!, a[3 * i + 2]!];
  return clip.joints.map(({ j, rot, pos, size, steps }) => {
    const rest = rig.joints[j]!.restLocal;
    const p: JointPose = {
      positionM: steps?.translation ? (stepAt(steps.translation, 3, local, side) as unknown as Vec3) : pos ? lerp(v(pos, k), v(pos, k1), f) : rest.positionM,
      rotation: steps?.rotation ? (stepAt(steps.rotation, 4, local, side) as unknown as Quat) : rot ? slerp(q(rot, k), q(rot, k1), f) : rest.rotation,
    };
    // Sizes are linear between samples, as glTF plays a linear scale channel.
    if (steps?.scale) p.size = stepAt(steps.scale, 3, local, side) as unknown as Vec3;
    else if (size) p.size = lerp(v(size, k), v(size, k1), f);
    return [j, p];
  });
}

// ---- Root track, visibility, holds -------------------------------------------------------------------------------

/**
 * Which side of an instant is asked for. "in" is the instant itself: spans own their start, not their end (the last
 * instant of a beat is closed). "out" is the limit from just before it: a span owns its end, not its start. The two
 * differ only at span edges; a release, a handover and a jump check compare them.
 */
export type Edge = "in" | "out";
/** The tick of local time u in beat i (see tickOf): every instant of the evaluator is one. */
const tickAt = (c: Ctx, i: number, u: number): number => tickIn(c.tl.beats[i]!, u);
/** Local time u taken to its tick: the one time the evaluator works at, so two times in one tick are one instant. */
const canon = (c: Ctx, i: number, u: number): number => {
  const b = c.tl.beats[i]!, n = b.endTick - b.startTick;
  return Math.round(u * n) / n;
};
/** Whether the local instant `a` of beat i has happened by local time u, on this side: their ticks, compared exactly. */
const past = (c: Ctx, i: number, a: number, u: number, side: Edge): boolean => passed(tickAt(c, i, a), tickAt(c, i, u), side);
/**
 * Whether a span of beat i owns local time u on this side: "in" owns its start and not its end (the last instant of a
 * beat is closed), "out" its end and not its start. The edges are ticks (see past).
 */
const covers = (c: Ctx, i: number, s: { from: number; to: number }, u: number, side: Edge) =>
  (past(c, i, s.from, u, side) && !past(c, i, s.to, u, side)) || (side === "in" && u === 1 && s.to === 1);
/** The out side of the first instant of a beat is the previous beat's end, which callers reach through start poses. */
const sideAt = (u: number, side: Edge): Edge => (u === 0 ? "in" : side);

const trackOf = (c: Ctx, i: number, id: Id) => c.tl.beats[i]?.beat?.tracks[id];

function holdsOn(c: Ctx, i: number, objectId: Id): Hold[] {
  const b = c.tl.beats[i]?.beat;
  if (!b) return [];
  return b.holds.filter((h) => h.objectId === objectId && rigOf(c.input, h.holderId)).sort((a, b) => a.from - b.from);
}

function startPose(c: Ctx, id: Id, i: number): Pose {
  if (i === 0) return c.input.scene.members[id]!.initial;
  const k = `${id}|${i}`;
  let p = c.start.get(k);
  if (!p) { p = rootPose(c, id, i - 1, 1, "in").pose; c.start.set(k, p); }
  return p;
}

function socketAt(c: Ctx, holderId: Id, hand: Hand, i: number, u: number, side: Edge): Pose | null {
  return full(c, holderId, i, u, side).hands?.[hand] ?? null;
}

/**
 * The hold's object offset from the hand socket. Authored, or for a handover left out and worked out from where the
 * giver's hand has the object at the instant of transfer, so the object neither moves nor turns as it changes hands.
 */
function offsetOf(c: Ctx, i: number, h: Hold): Pose {
  if (h.offset) return h.offset;
  let o = c.offsets.get(h);
  if (o) return o;
  o = IDENTITY;
  const giver = holdsOn(c, i, h.objectId).find((g) => g !== h && g.to === h.from && g.holderId !== h.holderId);
  if (giver) {
    const given = socketAt(c, giver.holderId, giver.hand, i, h.from, "out");
    const taking = socketAt(c, h.holderId, h.hand, i, h.from, "in");
    if (given && taking) o = poseMul(poseInv(taking), poseMul(given, offsetOf(c, i, giver)));
  }
  c.offsets.set(h, o);
  return o;
}
const IDENTITY: Pose = { positionM: [0, 0, 0], rotation: [0, 0, 0, 1] };

/** Root world pose. Held objects follow the hand socket and ignore their own keys; on release they stay where let go. */
export function rootPose(c: Ctx, id: Id, i: number, u: number, side: Edge = "in"): { pose: Pose; heldBy?: Id } {
  if (i > 0 && !c.tl.beats[i]!.beat) return rootPose(c, id, i - 1, 1, "in");
  u = canon(c, i, u);
  side = sideAt(u, side);
  const holds = holdsOn(c, i, id);
  const active = [...holds].reverse().find((h) => covers(c, i, h, u, side));
  if (active) {
    const s = socketAt(c, active.holderId, active.hand, i, u, side);
    if (s) return { pose: poseMul(s, offsetOf(c, i, active)), heldBy: active.holderId };
  }
  // The release anchor: where the hand had the object at the last instant it held it (its out side).
  const prev = [...holds].reverse().find((h) => past(c, i, h.to, u, side) && !(side === "in" && u === 1 && h.to === 1));
  let startAt = 0, start = startPose(c, id, i), fromRelease = false;
  if (prev) {
    const s = socketAt(c, prev.holderId, prev.hand, i, prev.to, "out");
    if (s) { startAt = prev.to; start = poseMul(s, offsetOf(c, i, prev)); fromRelease = true; }
  }
  const nextFrom = holds.reduce((first, h) => (past(c, i, h.from, u, side) ? first : Math.min(first, h.from)), Infinity);
  // Which keys the run takes is a question of instants, so it is asked in ticks (see tickAt), like every other edge.
  const tk = (x: number) => tickAt(c, i, x), t0 = tk(startAt), tEnd = nextFrom === Infinity ? Infinity : tk(nextFrom);
  const keys = (trackOf(c, i, id)?.poses ?? []).filter((k) => {
    const t = tk(k.at);
    return (fromRelease ? t > t0 : t >= t0) && t < tEnd && !holds.some((h) => t >= tk(h.from) && t < tk(h.to));
  });
  const run: { at: number; pose: Pose }[] = keys.length && tk(keys[0]!.at) === t0 && !fromRelease ? [] : [{ at: startAt, pose: start }];
  for (const k of keys) run.push({ at: k.at, pose: { positionM: k.positionM, rotation: k.rotation } });
  return { pose: sampleRun(run as Run, u) };
}

export function shownAt(c: Ctx, id: Id, i: number, u: number, side: Edge = "in"): boolean {
  if (i > 0 && !c.tl.beats[i]!.beat) return shownAt(c, id, i - 1, 1, "in");
  u = canon(c, i, u);
  side = sideAt(u, side);
  const keys = trackOf(c, i, id)?.visibility ?? [];
  let last: boolean | undefined;
  for (const k of keys) if (past(c, i, k.at, u, side)) last = k.shown;
  if (last !== undefined) return last;
  if (i === 0) return c.input.scene.members[id]!.shown;
  const k = `${id}|${i}`;
  let s = c.startShown.get(k);
  if (s === undefined) { s = shownAt(c, id, i - 1, 1); c.startShown.set(k, s); }
  return s;
}

// ---- Gait --------------------------------------------------------------------------------------------------------

type WalkTable = { from: number; to: number; us: number[]; phase: number[]; ground: Pose[]; phaseEnd: number };

function walkTable(c: Ctx, id: Id, i: number, mv: Move, rd: RestData, s: number): WalkTable {
  const key = `${id}|${i}|${mv.from}|${mv.to}`;
  let w = c.walks.get(key);
  if (w) return w;
  const D = c.tl.beats[i]!.durationS;
  const n = Math.max(2, Math.ceil((mv.to - mv.from) * D * 120)) + 1;
  const base = rd.rig.stride * s, maxStride = rd.rig.maxStride * s, vBase = base; // one cycle per second at the comfortable stride
  const us: number[] = [], phase: number[] = [], ground: Pose[] = [];
  let phi = 0, maxCad = 0, maxCadU = mv.from;
  for (let k = 0; k < n; k++) {
    const u = mv.from + ((mv.to - mv.from) * k) / (n - 1);
    const p = rootPose(c, id, i, u).pose;
    if (k > 0) {
      const dt = ((mv.to - mv.from) * D) / (n - 1);
      const ds = len(sub([p.positionM[0], 0, p.positionM[2]], [ground[k - 1]!.positionM[0], 0, ground[k - 1]!.positionM[2]]));
      const v = ds / dt;
      const stride = clamp(base * (v / vBase), 0.5 * base, maxStride);
      const cad = Math.max(v / stride, MIN_CADENCE_HZ);
      if (v / stride > maxCad) { maxCad = v / stride; maxCadU = u; }
      phi += cad * dt;
    }
    us.push(u); phase.push(phi); ground.push(p);
  }
  if (maxCad > MAX_CADENCE_HZ) c.diagnostics.fastWalk.set(key, { memberId: id, shotIndex: i, u: maxCadU, cadenceHz: maxCad });
  // The last phase at which the root still moves: plants beyond it stay at the final spot.
  let moveEnd = phase[n - 1]!;
  for (let k = n - 1; k > 0; k--) {
    if (len(sub(ground[k]!.positionM, ground[n - 1]!.positionM)) > 1e-6) { moveEnd = phase[k + 1] ?? phase[k]!; break; }
    if (k === 1) moveEnd = 0;
  }
  w = { from: mv.from, to: mv.to, us, phase, ground, phaseEnd: moveEnd };
  c.walks.set(key, w);
  return w;
}

function phaseAt(w: WalkTable, u: number): number {
  const { us, phase } = w;
  if (u <= us[0]!) return phase[0]!;
  if (u >= us[us.length - 1]!) return phase[phase.length - 1]!;
  let lo = 0, hi = us.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (us[m]! <= u) lo = m; else hi = m; }
  const f = (u - us[lo]!) / (us[hi]! - us[lo]!);
  return phase[lo]! + (phase[hi]! - phase[lo]!) * f;
}
function groundAtPhase(w: WalkTable, phi: number): Pose {
  const { phase, ground } = w;
  const target = clamp(phi, 0, w.phaseEnd);
  let lo = 0, hi = phase.length - 1;
  if (target <= phase[0]!) return ground[0]!;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (phase[m]! <= target) lo = m; else hi = m; }
  const span = phase[hi]! - phase[lo]!;
  const f = span > 1e-12 ? (target - phase[lo]!) / span : 0;
  const a = ground[lo]!, b = ground[hi]!;
  return { positionM: lerp(a.positionM, b.positionM, f), rotation: f < 0.5 ? a.rotation : b.rotation };
}

/** World foot (ankle) target for one side during a walk, plus whether it is planted. */
export function gaitFoot(w: WalkTable, u: number, offset: number, restAnkle: Vec3, liftM: number): { pos: Vec3; planted: boolean; stance: number } {
  const phi = phaseAt(w, u), q = phi - offset, n = Math.floor(q), f = q - n;
  const plant = (k: number): Vec3 => {
    const start = k + offset;
    const ph = start <= 0 ? 0 : Math.min(start + STANCE / 2, w.phaseEnd);
    const g = groundAtPhase(w, ph);
    const yawOnly = yawOf(g.rotation);
    return add(g.positionM, qrot(yawOnly, restAnkle));
  };
  if (f < STANCE) return { pos: plant(n), planted: true, stance: n };
  const p = smoothstep((f - STANCE) / (1 - STANCE));
  const a = plant(n), b = plant(n + 1);
  const pos = lerp(a, b, p);
  return { pos: [pos[0], pos[1] + liftM * Math.sin(Math.PI * p), pos[2]], planted: false, stance: n };
}

function yawOf(q: Quat): Quat {
  const f = qrot(q, [0, 0, 1]);
  const a = Math.atan2(f[0], f[2]);
  return [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
}

// ---- Posing ------------------------------------------------------------------------------------------------------

/** Edge length of a blend for a span of `spanS` seconds: 0.15 s, shortened to a third of a short span. */
const edgeS = (spanS: number) => Math.min(RAMP_S, spanS / 3);

/** Weight of a move at u: 0 at its edges, 1 once it has blended in, back to 0 at its end. */
function ramp(mv: { from: number; to: number }, u: number, D: number): number {
  const r = edgeS((mv.to - mv.from) * D);
  if (r <= 0) return 1;
  return smoothstep(Math.min((u - mv.from) * D, (mv.to - u) * D) / r);
}

/**
 * How far one hand is in its carrying pose: 1 while it holds something, blending in just before a hold starts and
 * out just after it ends, across shot boundaries too, so taking and letting go never snaps the arm.
 */
function carryWeight(c: Ctx, id: Id, i: number, u: number, hand: Hand): number {
  const B = c.tl.beats[i]!, D = B.durationS;
  const mine = (b: TimelineBeat | undefined) => (b?.beat?.holds ?? []).filter((h) => h.holderId === id && h.hand === hand);
  let w = 0;
  for (const h of mine(B)) {
    const t = tickAt(c, i, u);
    if (t >= tickAt(c, i, h.from) && t <= tickAt(c, i, h.to)) return 1;
    const r = edgeS((h.to - h.from) * D);
    if (r <= 0) continue;
    w = Math.max(w, smoothstep(1 - ((u < h.from ? h.from - u : u - h.to) * D) / r));
  }
  const next = c.tl.beats[i + 1], prev = c.tl.beats[i - 1];
  for (const h of mine(next)) if (h.from === 0) { const r = edgeS((h.to - h.from) * next!.durationS); if (r > 0) w = Math.max(w, smoothstep(1 - ((1 - u) * D) / r)); }
  for (const h of mine(prev)) if (h.to === 1) { const r = edgeS((h.to - h.from) * prev!.durationS); if (r > 0) w = Math.max(w, smoothstep(1 - (u * D) / r)); }
  return w;
}

type Solve = { elbow: Vec3; end: Vec3; shortM: number };
export function solveTwoBone(a: Vec3, l1: number, l2: number, target: Vec3, hint: Vec3): Solve {
  const d = sub(target, a), D = len(d);
  const dir = D > 1e-9 ? scale(d, 1 / D) : norm(hint);
  const Dc = clamp(D, Math.abs(l1 - l2) + 1e-6, (l1 + l2) * 0.9999);
  const x = (l1 * l1 - l2 * l2 + Dc * Dc) / (2 * Dc), y = Math.sqrt(Math.max(0, l1 * l1 - x * x));
  let perp = sub(hint, scale(dir, dot(hint, dir)));
  if (len(perp) < 1e-6) perp = cross(dir, Math.abs(dir[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]);
  perp = norm(perp);
  return { elbow: add(add(a, scale(dir, x)), scale(perp, y)), end: add(a, scale(dir, Dc)), shortM: Math.max(0, D - (l1 + l2) * 0.9999) };
}

type MGlobal = { pos: Vec3; rot: Quat; eff: number };

/** Evaluate one member fully at beat i, local time u, on one side of that instant. Memoized per context, frozen. */
export function full(c: Ctx, id: Id, i: number, u: number, side: Edge = "in"): EvaluatedMember {
  u = canon(c, i, u);
  side = sideAt(u, side);
  // A blank shot shows the previous shot's last solved pose, joints included.
  if (i > 0 && !c.tl.beats[i]!.beat) return full(c, id, i - 1, 1, "in");
  const key = `${id}|${i}|${u}|${side}`;
  const hit = c.full.get(key);
  if (hit) return hit;
  if (c.visiting.has(key)) throw new Error(`evaluation cycle at ${key}`);
  c.visiting.add(key);
  try {
    const member = c.input.scene.members[id]!;
    const root = rootPose(c, id, i, u, side);
    const shown = shownAt(c, id, i, u, side);
    const s = fitScale(c.input, id);
    const out: EvaluatedMember = { world: root.pose, shown, scale: s, ...(root.heldBy ? { heldBy: root.heldBy } : {}) };
    const rd = member.source.kind === "model" ? restOf(c, id) : null;
    const prof = profileOf(c.input, id);
    if (rd && prof) Object.assign(out, pose(c, id, i, u, side, root.pose, rd, prof, s));
    else if (prof && member.source.kind === "model") {
      const sk = skeletonRestOf(c, id);
      if (sk) out.jointLocal = skeletonPose(c, id, i, u, side, sk, prof);
    }
    if (c.full.size > 50_000) c.full.clear();
    // Cached results are shared between callers: frozen so no caller can change what the next one sees.
    deepFreeze(out);
    c.full.set(key, out);
    return out;
  } finally {
    c.visiting.delete(key);
  }
}

const blendPose = (a: Pose, b: Pose, w: number): Pose => (w <= 0 ? a : w >= 1 ? b : { positionM: lerp(a.positionM, b.positionM, w), rotation: slerp(a.rotation, b.rotation, w) });

function pose(c: Ctx, id: Id, i: number, u: number, side: Edge, world: Pose, rd: RestData, prof: AssetProfile, s: number): Pick<EvaluatedMember, "jointLocal" | "hands"> {
  const { rig, order, model } = rd;
  const m2m = prof.modelToMember;
  const D = c.tl.beats[i]!.durationS;
  // Breathing and waving run on show time without the blank shots, which hold the pose still.
  const t = c.activeStart[i]! + u * D;
  const H = c.input.scene.members[id]!.heightM;
  const moves = (trackOf(c, i, id)?.moves ?? []).filter((m) => covers(c, i, m, u, side));

  // Rest globals in member space (metres).
  const mrest: MGlobal[] = model.map((g) => ({ pos: scale(poseApply(m2m, g.pos), s), rot: qnorm(qmul(m2m.rotation, g.rot)), eff: s * g.scale }));
  const rest: Pose[] = rig.joints.map((j) => j.restLocal);
  const locals: Pose[] = [...rest];
  const fk = (): MGlobal[] => {
    const out = new Array<MGlobal>(rig.joints.length);
    for (const j of order) {
      const jt = rig.joints[j]!, l = locals[j]!;
      if (jt.parent === null) out[j] = { pos: scale(poseApply(m2m, l.positionM), s), rot: qnorm(qmul(m2m.rotation, l.rotation)), eff: s * jt.scale };
      else { const p = out[jt.parent]!; out[j] = { pos: add(p.pos, qrot(p.rot, scale(l.positionM, p.eff))), rot: qnorm(qmul(p.rot, l.rotation)), eff: p.eff * jt.scale }; }
    }
    return out;
  };
  const setGlobalRot = (g: MGlobal[], j: number, rot: Quat) => {
    const p = rig.joints[j]!.parent;
    const parentRot = p === null ? m2m.rotation : g[p]!.rot;
    locals[j] = { positionM: locals[j]!.positionM, rotation: qnorm(qmul(qconj(parentRot), rot)) };
  };
  const setGlobalPos = (g: MGlobal[], j: number, pos: Vec3) => {
    const p = rig.joints[j]!.parent;
    let lp: Vec3;
    if (p === null) lp = qrot(qconj(m2m.rotation), sub(scale(pos, 1 / s), m2m.positionM));
    else lp = scale(qrot(qconj(g[p]!.rot), sub(pos, g[p]!.pos)), 1 / g[p]!.eff);
    locals[j] = { positionM: lp, rotation: locals[j]!.rotation };
  };
  const solveLimb = (limb: { upper: number; lower: number; end: number; bendHint: Vec3 }, target: Vec3, keepEndRot: Quat | null) => {
    let g = fk();
    const a = g[limb.upper]!.pos, b = g[limb.lower]!.pos, e = g[limb.end]!.pos;
    const l1 = len(sub(b, a)), l2 = len(sub(e, b));
    const sol = solveTwoBone(a, l1, l2, target, limb.bendHint);
    setGlobalRot(g, limb.upper, qnorm(qmul(qfromTo(norm(sub(b, a)), norm(sub(sol.elbow, a))), g[limb.upper]!.rot)));
    g = fk();
    const b2 = g[limb.lower]!.pos, e2 = g[limb.end]!.pos;
    setGlobalRot(g, limb.lower, qnorm(qmul(qfromTo(norm(sub(e2, b2)), norm(sub(sol.end, b2))), g[limb.lower]!.rot)));
    if (keepEndRot) { g = fk(); setGlobalRot(g, limb.end, keepEndRot); }
    return sol;
  };
  // The grip point and its frame (member space). The socket offset is in model units with the hand joint's own scale
  // already included (rig detection measures it on the scaled skeleton), so only the fit scale is applied here.
  const sockets = rig.handSockets;
  const socketOf = (A: { upper: number; lower: number; end: number; bendHint: Vec3 }, side: Hand): { pos: Vec3; rot: Quat } => {
    const g2 = fk();
    const sh = g2[A.upper]!.pos, hand = g2[A.end]!.pos, elbow = g2[A.lower]!.pos;
    const yS = norm(sub(elbow, hand));
    const line = sub(hand, sh), lineLen = len(line);
    let bend = lineLen > 1e-9 ? sub(elbow, add(sh, scale(line, dot(sub(elbow, sh), line) / (lineLen * lineLen)))) : A.bendHint;
    if (len(bend) < 1e-4 * H) bend = A.bendHint;
    bend = sub(bend, scale(yS, dot(bend, yS)));
    const xS = norm(cross(norm(bend), yS)), zS = cross(xS, yS);
    const rot = quatFromRot([xS[0], xS[1], xS[2], yS[0], yS[1], yS[2], zS[0], zS[1], zS[2]]);
    return { pos: add(hand, qrot(rot, scale(sockets[side].positionM, s))), rot };
  };
  const gripLen = (side: Hand) => len(sockets[side].positionM) * s;

  // ---- Base pose: breathing, legs (rest stance or walk), arms hanging or carrying. One base move at a time.
  const walk = moves.find((m) => m.kind === "walk");
  const clipMove = moves.find((m) => m.kind === "clip");
  const legLen = (rd.legLen.left + rd.legLen.right) / 2 * s;
  const wWalk = walk ? ramp(walk, u, D) : 0;
  const toMember = poseInv(world);
  const feet: Record<Hand, Vec3> = { left: mrest[rig.legs.left.end]!.pos, right: mrest[rig.legs.right.end]!.pos };
  let phi = 0;
  if (walk) {
    const w = walkTable(c, id, i, walk, rd, s);
    phi = phaseAt(w, u);
    for (const leg of HANDS) {
      const ankle = mrest[rig.legs[leg].end]!.pos;
      const g = gaitFoot(w, u, leg === "left" ? 0 : 0.5, ankle, 0.12 * legLen);
      feet[leg] = lerp(ankle, poseApply(toMember, g.pos), wWalk);
    }
  }
  {
    let pelvisPos = add(mrest[rig.pelvis]!.pos, [0, 0.003 * H * Math.sin(2 * Math.PI * 0.25 * t) - wWalk * 0.012 * legLen * (1 - Math.cos(4 * Math.PI * phi)) / 2, 0]);
    let g = fk();
    setGlobalPos(g, rig.pelvis, pelvisPos);
    g = fk();
    let drop = 0;
    for (const leg of HANDS) {
      const L = rig.legs[leg];
      const hip = g[L.upper]!.pos, l1 = len(sub(mrest[L.lower]!.pos, mrest[L.upper]!.pos)), l2 = len(sub(mrest[L.end]!.pos, mrest[L.lower]!.pos));
      const R = 0.995 * (l1 + l2), f = feet[leg];
      const dh = Math.hypot(hip[0] - f[0], hip[2] - f[2]);
      const maxY = f[1] + Math.sqrt(Math.max(0, R * R - dh * dh));
      drop = Math.max(drop, hip[1] - maxY);
    }
    if (drop > 0) { pelvisPos = add(pelvisPos, [0, -drop, 0]); setGlobalPos(g, rig.pelvis, pelvisPos); }
  }
  for (const leg of HANDS) solveLimb(rig.legs[leg], feet[leg], mrest[rig.legs[leg].end]!.rot);
  for (const hand of HANDS) {
    const sg = hand === "left" ? 1 : -1;
    const A = rig.arms[hand];
    const sh = fk()[A.upper]!.pos, armLen = rd.armLen[hand] * s;
    let dir: Vec3 = norm([sg * 0.12, -1, 0.04]);
    if (walk) {
      const ang = sg * -0.32 * Math.sin(2 * Math.PI * phi) * wWalk;
      dir = norm(qrot([Math.sin(ang / 2), 0, 0, Math.cos(ang / 2)], dir));
    }
    const hang = add(sh, scale(dir, armLen * 0.97));
    const carry = add(sh, scale(norm([sg * 0.15, -0.75, 0.6]), armLen * 0.85));
    solveLimb(A, lerp(hang, carry, carryWeight(c, id, i, u, hand)), null);
  }

  // ---- A clip drives every joint it animates, blended in and out at its edges. Its height plays; its horizontal
  // travel does not, so the member stays where it was placed.
  const clip = clipMove?.kind === "clip" ? clipOf(c, id, rig, clipMove.clipId) : null;
  if (clip && clipMove) {
    const wClip = ramp(clipMove, u, D);
    if (wClip > 0) {
      const base = [...locals];
      for (let j = 0; j < locals.length; j++) locals[j] = rest[j]!;
      for (const [j, p] of clipPose(rig, clip, tickAt(c, i, clipMove.from), tickAt(c, i, u), side)) locals[j] = p;
      const g = fk(), pp = g[rig.pelvis]!.pos;
      setGlobalPos(g, rig.pelvis, [mrest[rig.pelvis]!.pos[0], pp[1], mrest[rig.pelvis]!.pos[2]]);
      for (let j = 0; j < locals.length; j++) locals[j] = blendPose(base[j]!, locals[j]!, wClip);
    }
  }

  // ---- Overlays, one per hand: a reach or a wave, solved from the arm underneath and blended from it and back.
  for (const hand of HANDS) {
    const ov = moves.find((mv) => (mv.kind === "wave" || mv.kind === "reach") && mv.hand === hand);
    if (!ov) continue;
    const w = ramp(ov, u, D);
    if (w <= 0) continue;
    const sg = hand === "left" ? 1 : -1;
    const A = rig.arms[hand];
    const under = { upper: locals[A.upper]!, lower: locals[A.lower]! };
    const sh = fk()[A.upper]!.pos, armLen = rd.armLen[hand] * s;
    let goal: Vec3 | null = null;
    if (ov.kind === "wave") goal = add(sh, add(scale(norm([sg * 0.45, 0.8, 0.25]), armLen * 0.9), [sg * 0.12 * armLen * Math.sin(2 * Math.PI * 1.6 * t), 0, 0]));
    else if (ov.kind === "reach") {
      const tw = reachPoint(c, id, ov.targetId, i, u, side);
      if (tw) goal = poseApply(toMember, tw);
    }
    if (!goal) continue;
    if (ov.kind === "wave") solveLimb(A, goal, null);
    else {
      // Aim the grip, not the wrist: the socket sits beyond the hand joint along the forearm. The grip direction
      // depends on the solved forearm, so the aim is corrected until the socket lands on the goal or the arm runs out.
      let target = sub(goal, scale(norm(sub(goal, sh)), gripLen(hand)));
      solveLimb(A, target, null);
      let sk = socketOf(A, hand);
      for (let k = 0; k < 3; k++) {
        const miss = sub(goal, sk.pos);
        if (len(miss) < 1e-6 * H) break;
        target = add(target, miss);
        solveLimb(A, target, null);
        sk = socketOf(A, hand);
      }
      // What is left over once the arm has done what it can: too far away, or too close to fold onto.
      const left = len(sub(goal, sk.pos));
      if (w >= 0.999 && left > 0.02 * H) {
        const kind = len(sub(goal, sh)) > armLen + gripLen(hand) ? "far" : "near";
        const dk = `${id}|${i}|${hand}|${ov.from}`;
        if ((c.diagnostics.reachShortM.get(dk)?.shortM ?? 0) < left) c.diagnostics.reachShortM.set(dk, { memberId: id, hand, shotIndex: i, from: ov.from, u, shortM: left, kind });
      }
    }
    if (w < 1) {
      locals[A.upper] = { positionM: under.upper.positionM, rotation: slerp(under.upper.rotation, locals[A.upper]!.rotation, w) };
      locals[A.lower] = { positionM: under.lower.positionM, rotation: slerp(under.lower.rotation, locals[A.lower]!.rotation, w) };
    }
  }

  const handsOut: Partial<Record<Hand, Pose>> = {};
  for (const hand of HANDS) {
    const { pos, rot } = socketOf(rig.arms[hand], hand);
    handsOut[hand] = poseMul(world, { positionM: pos, rotation: qnorm(qmul(rot, sockets[hand].rotation)) });
  }
  return { jointLocal: locals.map((l) => ({ positionM: l.positionM, rotation: l.rotation })), hands: handsOut as Record<Hand, Pose> };
}

/**
 * A skeleton that is not a calibrated figure holds its rest pose and plays its own clips, blended in and out at the
 * clip's edges like a figure's. Nothing else moves it: no breathing, no legs solved to the floor, no overlays. The
 * clip's sideways travel is taken out by moving the whole skeleton (every root joint) so the anchor keeps its rest
 * position across the floor; the clip's height and turns play as they are.
 */
function skeletonPose(c: Ctx, id: Id, i: number, u: number, side: Edge, sk: SkeletonRest, prof: AssetProfile): JointPose[] {
  const D = c.tl.beats[i]!.durationS;
  const rest: Pose[] = sk.joints.map((j) => j.restLocal);
  const out = rest.map((l) => ({ positionM: l.positionM, rotation: l.rotation }));
  const mv = (trackOf(c, i, id)?.moves ?? []).find((m) => m.kind === "clip" && covers(c, i, m, u, side));
  const clip = mv?.kind === "clip" ? clipOf(c, id, sk, mv.clipId) : null;
  if (!clip || !mv) return out;
  const w = ramp(mv, u, D);
  if (w <= 0) return out;
  const posed: JointPose[] = [...rest];
  for (const [j, p] of clipPose(sk, clip, tickAt(c, i, mv.from), tickAt(c, i, u), side)) posed[j] = p;
  // Blend from rest first, then take the anchor's sideways move (member axes; height kept) off every root, so the
  // anchor stays over the path while a turning root blends in too. A size blends from the rest scale like a place.
  return inPlace(sk.frame, posed.map((p, k) => {
    const b: JointPose = blendPose(rest[k]!, p, w);
    if (!p.size) return b;
    const r = sk.joints[k]!.scale;
    return { positionM: b.positionM, rotation: b.rotation, size: w >= 1 ? p.size : lerp([r, r, r], p.size, w) };
  }));
}

/** Where a hand reaches for a member: people meet halfway at hand height; objects are reached at their middle or holder's hand. */
function reachPoint(c: Ctx, id: Id, targetId: Id, i: number, u: number, side: Edge): Vec3 | null {
  const me = c.input.scene.members[id]!, tm = c.input.scene.members[targetId];
  if (!tm) return null;
  const mine = rootPose(c, id, i, u, side).pose.positionM;
  if (tm.role === "character") {
    const other = rootPose(c, targetId, i, u, side).pose.positionM;
    const mid = lerp(mine, other, 0.5);
    return [mid[0], REACH_HEIGHT * Math.min(me.heightM, tm.heightM) + Math.min(mine[1], other[1]), mid[2]];
  }
  const active = [...holdsOn(c, i, targetId)].reverse().find((h) => covers(c, i, h, u, side));
  // Reaching for what someone else holds goes to their hand; reaching while holding it is refused when the scene is built.
  if (active) return socketAt(c, active.holderId, active.hand, i, u, side)?.positionM ?? null;
  const p = rootPose(c, targetId, i, u, side).pose;
  return poseApply(p, [0, tm.heightM / 2, 0]);
}

// ---- Public API --------------------------------------------------------------------------------------------------

/** Evaluate every member at show time t, on the given side of that instant (see Edge). Never throws on a snapshot. */
export function evaluate(input: Snapshot, t: number, side: Edge = "in"): EvaluatedFrame {
  return evaluateIn(context(input), t, side);
}
export function evaluateIn(c: Ctx, t: number, side: Edge = "in"): EvaluatedFrame {
  const { index, u } = beatAt(c, t, side);
  const members: Record<Id, EvaluatedMember> = {};
  for (const id of Object.keys(c.input.scene.members).sort()) members[id] = full(c, id, index, u, side);
  return { timeS: Math.min(Math.max(t, 0), c.tl.totalS), shotId: c.tl.beats[index]!.shotId, members };
}
/** The beat and local time that own show time t on the given side: the "out" side of a shot's first instant is the
 * end of the shot before it. */
export function beatAt(c: Ctx, t: number, side: Edge): { index: number; u: number } {
  const { index, u } = locate(c.tl, t);
  return side === "out" && u === 0 && index > 0 ? { index: index - 1, u: 1 } : { index, u };
}
/** One member at show time t on the given side. */
export function memberIn(c: Ctx, id: Id, t: number, side: Edge): EvaluatedMember {
  const { index, u } = beatAt(c, t, side);
  return full(c, id, index, u, side);
}

export type BakedMember = {
  shown: boolean[];
  world: Pose[];
  scale: number;
  heldBy: (Id | null)[];
  jointLocal?: JointPose[][];
};
export type Baked = {
  fps: number;
  totalS: number;
  /** times[i] is frame i. All but the last are i/fps; the last is the exact end (an explicit final sample). */
  times: number[];
  shotIds: Id[];
  members: Record<Id, BakedMember>;
  revision: string;
};

export function bake(input: Snapshot): Baked {
  const c = context(input);
  return bakeIn(c, sampleTimes(c.tl.totalS));
}
/** Sample a context at the given times, each on its side of the instant ("in" when not given). Values shared with the cache are frozen. */
export function bakeIn(c: Ctx, times: readonly number[], sides?: readonly Edge[]): Baked {
  const input = c.input;
  const members: Record<Id, BakedMember> = {};
  const ids = Object.keys(input.scene.members).sort();
  for (const id of ids) members[id] = { shown: [], world: [], scale: fitScale(input, id), heldBy: [] };
  const shotIds: Id[] = [];
  for (const [k, t] of times.entries()) {
    const f = evaluateIn(c, t, sides?.[k] ?? "in");
    shotIds.push(f.shotId);
    for (const id of ids) {
      const e = f.members[id]!, b = members[id]!;
      b.shown.push(e.shown); b.world.push(e.world); b.heldBy.push(e.heldBy ?? null);
      if (e.jointLocal) (b.jointLocal ??= []).push(e.jointLocal as JointPose[]);
    }
  }
  return { fps: FPS, totalS: c.tl.totalS, times: [...times], shotIds, members, revision: input.revision };
}

/** How far the two sides of an instant may differ and still be one pose: far below anything a player could show. */
const SAME_SIDES = { positionM: 1e-7, rotationRad: 1e-6, size: 1e-7 };
const sameSides = (a: EvaluatedMember, b: EvaluatedMember): boolean => {
  if (a.shown !== b.shown) return false;
  if (dist3(a.world.positionM, b.world.positionM) > SAME_SIDES.positionM || qangle(a.world.rotation, b.world.rotation) > SAME_SIDES.rotationRad) return false;
  const x = a.jointLocal, y = b.jointLocal;
  if (!x || !y) return !x === !y;
  return x.every((p, j) => {
    const q = y[j]!;
    if (dist3(p.positionM, q.positionM) > SAME_SIDES.positionM * Math.max(1, Math.hypot(...p.positionM)) || qangle(p.rotation, q.rotation) > SAME_SIDES.rotationRad) return false;
    const ps = p.size, qs = q.size;
    return !ps && !qs ? true : [0, 1, 2].every((i) => Math.abs((ps?.[i] ?? 1) - (qs?.[i] ?? 1)) <= SAME_SIDES.size * Math.max(1, Math.abs(ps?.[i] ?? 1)));
  });
};
const dist3 = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Most instants jumpsIn asks both sides of: far more than a package can hold (MAX_HOLDS), so a show over it is refused unasked. */
export const MAX_JUMP_CANDIDATES = 20_000;

/**
 * Every tick of the show at which some member jumps: its two sides (see Edge) differ, in visibility, place, turn or
 * pose. A player joins two samples by a line, so a jump between two frames (or at one) is smeared over the frame before
 * it unless both of its sides are written: what shows and hides, cuts, a clip that starts or stops at once, a STEP key,
 * a loop that does not close. Found by asking both sides at every tick where anything can change: shot edges, the
 * ends of moves, holds, pose and visibility keys, and each clip's STEP keys and loop ends, each at the tick the
 * evaluator has it at. Sorted ticks; null when there are more than MAX_JUMP_CANDIDATES places to ask.
 */
export function jumpsIn(c: Ctx): number[] | null {
  const at = new Set<number>();
  const ids = Object.keys(c.input.scene.members).sort();
  const add = (t: number) => { if (t > 0 && t <= c.tl.totalTick) at.add(t); return at.size <= MAX_JUMP_CANDIDATES; };
  for (const b of c.tl.beats) {
    const tk = (u: number) => tickIn(b, u);
    if (b.index > 0 && !add(b.startTick)) return null;
    if (!b.beat) continue;
    for (const h of b.beat.holds) if (!add(tk(h.from)) || !add(tk(h.to))) return null;
    for (const [id, tr] of Object.entries(b.beat.tracks)) {
      for (const k of tr.poses ?? []) if (!add(tk(k.at))) return null;
      for (const k of tr.visibility ?? []) if (!add(tk(k.at))) return null;
      for (const mv of tr.moves ?? []) {
        const start = tk(mv.from), end = tk(mv.to);
        if (!add(start) || !add(end)) return null;
        if (mv.kind !== "clip" || !c.input.scene.members[id]) continue;
        const cs = clipSamplesOf(c.input, id, mv.clipId);
        if (!cs || !(cs.durationS > 0)) continue;
        // Each key at its tick in its pass, and each pass at the tick clipAt starts it at.
        const keys = [...new Set(cs.joints.flatMap((cj) => [cj.steps?.rotation, cj.steps?.translation, cj.steps?.scale].flatMap((st) => (st ? st.at.slice(1).map(tickOf) : []))))].sort((x, y) => x - y);
        const d = cs.durationS * TICK_RATE;
        for (let n = 0; ; n++) {
          const p = start + Math.round(n * d);
          if (p > end) break;
          if (n > 0 && !add(p)) return null;
          for (const k of keys) { if (p + k > end) break; if (!add(p + k)) return null; }
          if (!cs.loops) break;
        }
      }
    }
  }
  const out: number[] = [];
  for (const t of [...at].sort((a, b) => a - b)) {
    if (ids.some((id) => !sameSides(memberIn(c, id, t / TICK_RATE, "out"), memberIn(c, id, t / TICK_RATE, "in")))) out.push(t);
  }
  return out;
}

/**
 * Model-space joint globals (model units) for an evaluated member whose joints keep their rest scale: what a skinning
 * step and the export need. A pose with sizes has no single scale per joint: use jointMatrices.
 */
export function jointGlobals(rig: { joints: readonly Joint[] }, jointLocal: readonly Pose[]): Global[] {
  if (hasSize(jointLocal)) throw new Error("this pose changes joint sizes: compose it with jointMatrices");
  return globals(rig.joints, jointLocal);
}

/** World positions of every joint, for comparisons against exported files. */
export function jointWorldPositions(input: Snapshot, memberId: Id, e: EvaluatedMember): Vec3[] {
  const rig = skeletonOf(input, memberId), prof = profileOf(input, memberId);
  if (!rig || !prof || !e.jointLocal) return [];
  return jointPositions(rig.joints, e.jointLocal).map((p) => poseApply(e.world, scale(poseApply(prof.modelToMember, p), e.scale)));
}

/**
 * Foot sliding, measured only: for each contact interval (show seconds) and each chosen joint, the largest horizontal
 * (world x, z) distance in metres the joint travels from where it was at the interval's start, sampled at both ends and
 * every timeline frame between. The caller picks the feet and says when each is planted; nothing is corrected. A
 * member without posed joints gives zeros. Each interval must be two finite times, the first not after the second;
 * it is clamped to the show (0 to its total length), so sampling never runs past the last frame.
 */
export function footSlideM(input: Snapshot, memberId: Id, feet: readonly number[], contacts: readonly { fromS: number; toS: number }[]): number[][] {
  const at = (t: number) => {
    const e = evaluate(input, t).members[memberId];
    return e ? jointWorldPositions(input, memberId, e) : [];
  };
  const totalS = timelineOf(input).totalS;
  return contacts.map((c) => {
    if (!Number.isFinite(c.fromS) || !Number.isFinite(c.toS) || c.fromS > c.toS) {
      throw new Error("a contact interval must be two finite times, the first not after the second");
    }
    const fromS = Math.min(Math.max(c.fromS, 0), totalS), toS = Math.min(Math.max(c.toS, 0), totalS);
    const times = [fromS];
    for (let k = Math.floor(fromS * FPS) + 1; k / FPS < toS; k++) times.push(k / FPS);
    if (toS > fromS) times.push(toS);
    const start = at(fromS), most = feet.map(() => 0);
    for (const t of times) {
      const now = at(t);
      feet.forEach((f, i) => {
        const a = start[f], b = now[f];
        if (a && b) most[i] = Math.max(most[i]!, Math.hypot(b[0] - a[0], b[2] - a[2]));
      });
    }
    return most;
  });
}

export const memberOf = (input: Snapshot, id: Id): Member | undefined => input.scene.members[id];
