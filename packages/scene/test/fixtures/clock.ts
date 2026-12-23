// The acceptance gate's random shows and its oracle (see clock.gate.test.ts), shared with the fixed regressions.
import { evaluate } from "../../src/evaluate.ts";
import { expectedReadback, planExport, readbackQuery, samplesOf, timeCodeOf, timeOfCode, verifyReadback, type ExportPlan, type Readback } from "../../src/export/index.ts";
import { inspectGlb } from "../../src/glb/index.ts";
import { dist, lerp, qangle, qaxis, qmul, slerp } from "../../src/math.ts";
import type { AssetMotion, AssetProfile, Beat, Member, Quat, SceneV1, ShotInput, Snapshot, Vec3 } from "../../src/types.ts";
import { ANIMAL_BOXES, ANIMAL_JOINTS, makeSkeletonGlb, type SkClip } from "./animal.ts";
import { build, MAKE_ID } from "./build.ts";
import { makeFigureGlb, makePropGlb } from "./glb-writer.ts";
import { pose } from "./proof.ts";

const FPS = 24, TICKS = 24000;

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!, chance: (p: number) => next() < p };
}

const I: Quat = [0, 0, 0, 1];
const turn = (d: number): Quat => qaxis([0, 1, 0], (d * Math.PI) / 180);
const near = (r: ReturnType<typeof rng>) => (r.chance(0.2) ? 0 : (r.next() * 2 - 1) * 2e-4);

/** A clip for a four-legged skeleton: the head turns in STEP keys near whole frames and near each other; the tail rises and falls. */
function clipOf(r: ReturnType<typeof rng>): { clip: SkClip; durationS: number } {
  const durationS = r.chance(0.5) ? Math.max(0.3, Math.round((0.3 + r.next() * 0.7) * FPS) / FPS + near(r)) : 0.3 + r.next() * 0.7;
  const loops = r.chance(0.5);
  const times = [0];
  for (let k = 0; k < 1 + r.int(4); k++) {
    const last = times.at(-1)!;
    const t = r.chance(0.4) ? last + 1e-5 + r.next() * 2e-4 : Math.round((last + 0.02 + r.next() * 0.2) * FPS) / FPS + near(r);
    if (t > last + 5e-6 && t < durationS - 5e-6) times.push(t);
  }
  times.push(durationS);
  const angles = times.map((_, k) => (k === 0 ? 0 : r.pick([-40, -15, 25, 60])));
  if (loops) angles[angles.length - 1] = 0;
  const tail = (y: number) => [0, 0.05 + y, -0.35];
  return {
    durationS,
    clip: {
      name: "act",
      channels: [
        { node: "head", path: "rotation", interpolation: "STEP", times, values: angles.flatMap((d) => [...turn(d)]) },
        { node: "tail", path: "translation", times: [0, durationS / 2, durationS], values: [...tail(0), ...tail(0.1), ...tail(loops ? 0 : 0.05)] },
      ],
    },
  };
}

export type Show = { input: Snapshot; bytes: Record<string, Uint8Array>; events: number[] };

export function showOf(seed: number): Show {
  const r = rng(seed);
  const shots: ShotInput[] = [];
  for (let i = 0, n = 1 + r.int(4); i < n; i++) {
    const base = 0.5 + r.next() * 1.0;
    const durationS = r.chance(0.6) ? Math.max(0.5, Math.round(base * FPS) / FPS + Math.abs(near(r))) : base;
    shots.push({ id: `shot-${i}`, title: `Shot ${i}`, caption: "Things happen.", durationS, transition: "cut" });
  }
  const starts: number[] = [];
  let total = 0;
  for (const s of shots) { starts.push(total); total += s.durationS; }
  const events: number[] = [];
  /** A local time in beat i near a target: a whole frame inside it, its end, its start, or an event already made. */
  const localNear = (i: number): number => {
    const a = starts[i]!, D = shots[i]!.durationS;
    const inside = events.filter((t) => t >= a && t <= a + D);
    const kind = r.int(inside.length ? 5 : 4);
    let t: number;
    if (kind === 0) t = a + D;
    else if (kind === 1) t = a;
    else if (kind === 4) t = r.pick(inside) + near(r);
    else t = Math.round((a + r.next() * D) * FPS) / FPS + near(r);
    const u = Math.min(1, Math.max(0, (t - a) / D));
    events.push(a + u * D);
    return u;
  };
  const { clip, durationS: clipS } = clipOf(r);
  const skBytes = makeSkeletonGlb(ANIMAL_JOINTS, ANIMAL_BOXES, [clip], [0.7, 0.5, 0.3]);
  const sk = inspectGlb(skBytes);
  if (!sk.ok) throw new Error(`seed ${seed}: the skeleton was refused: ${sk.errors.join("; ")}`);
  const boxBytes = makePropGlb([0.3, 0.5, 0.3], [0.9, 0.2, 0.2], false);
  const bx = inspectGlb(boxBytes);
  if (!bx.ok) throw new Error(bx.errors.join("; "));
  // Half the shows have a figure who takes and lets go of the boxes, its hold edges near frames and events too.
  const holder = r.chance(0.5);
  const hBytes = holder ? makeFigureGlb({ rest: "arms-out", naming: "mixamo", rollDeg: 0, color: [0.85, 0.35, 0.25] }) : undefined;
  const hf = hBytes ? inspectGlb(hBytes) : undefined;
  if (hf && !hf.ok) throw new Error(hf.errors.join("; "));
  const model = (digest: string) => ({ kind: "model" as const, asset: { itemId: `item-${digest.slice(0, 6)}`, digest } });
  const members: Record<string, Member> = {
    a: { name: "A", role: "prop", source: model(bx.profile.digest), heightM: 0.012, initial: pose([0.03, 0, 0.03]), shown: true },
    b: { name: "B", role: "prop", source: model(bx.profile.digest), heightM: 0.012, initial: pose([-0.03, 0, 0.03]), shown: r.chance(0.5) },
    sk: { name: "Sk", role: "character", source: model(sk.profile.digest), heightM: 0.05, initial: pose([0, 0, -0.02]), shown: true },
    ...(hf?.ok ? { h: { name: "H", role: "character" as const, source: model(hf.profile.digest), heightM: 0.08, initial: pose([-0.06, 0, 0], 90), shown: true } } : {}),
  };
  const grip = { positionM: [0.004, 0, 0] as Vec3, rotation: [0, 0, 0, 1] as Quat };
  const beats: Record<string, Beat> = {};
  shots.forEach((s, i) => {
    const tracks: Record<string, Beat["tracks"][string]> = {};
    const keys = (n: number) => [...new Set(Array.from({ length: n }, () => Math.round(localNear(i) * 1e6) / 1e6))].sort((x, y) => x - y);
    for (const id of ["a", "b"]) {
      const vis = keys(r.int(3)).map((at) => ({ at, shown: r.chance(0.5) }));
      const poses = id === "b" ? keys(r.int(3)).filter((at) => at > 0).map((at) => ({ at, ...pose([-0.03 + r.next() * 0.02, 0, 0.03 + r.next() * 0.02]) })) : [];
      tracks[id] = { ...(vis.length ? { visibility: vis } : {}), ...(poses.length ? { poses } : {}) };
    }
    const edges = keys(2);
    const from = edges.length === 2 ? edges[0]! : 0, to = edges.length === 2 ? edges[1]! : 1;
    if (to - from > 0.05 && r.chance(0.85)) tracks.sk = { moves: [{ from, to, kind: "clip", clipId: "act" }], ...(r.chance(0.3) ? { visibility: keys(1).map((at) => ({ at, shown: r.chance(0.5) })) } : {}) };
    // Holds of a box by one hand each, near frames and events: a box jumps to the hand and stays where it is let go.
    const holds: Beat["holds"][number][] = [];
    if (holder) for (const [objectId, hand] of [["a", "right"], ["b", "left"]] as const) {
      if (!r.chance(0.6)) continue;
      const e = keys(2);
      if (e.length === 2 && e[1]! - e[0]! > 1e-6) holds.push({ from: e[0]!, to: e[1]!, objectId, holderId: "h", hand, offset: grip });
    }
    beats[s.id] = { needs: [], tracks, holds };
  });
  const scene: SceneV1 = {
    version: 1, storyboardMakeId: MAKE_ID(21), card: { widthM: 0.127, heightM: 0.178 },
    viewer: { distanceM: 0.45, elevationDeg: 35, azimuthDeg: 0, sweepDeg: 40, verticalFovDeg: 50, aspect: 0.6 },
    members, beats,
  };
  const assets: Record<string, AssetProfile> = { [sk.profile.digest]: sk.profile, [bx.profile.digest]: bx.profile, ...(hf?.ok ? { [hf.profile.digest]: hf.profile } : {}) };
  const motion: Record<string, AssetMotion> = { [sk.profile.digest]: sk.motion };
  const input = build({ scene, shots, assets, motion });
  // Clip key and loop-end instants on the stage, for the ticks the gate looks at.
  for (const [i, s] of shots.entries()) {
    const mv = beats[s.id]!.tracks.sk?.moves?.[0];
    if (!mv) continue;
    const start = starts[i]! + mv.from * s.durationS, end = starts[i]! + mv.to * s.durationS;
    for (let n = 0; start + n * clipS <= end && n < 50; n++) for (const k of clip.channels[0]!.times) if (start + n * clipS + k <= end) events.push(start + n * clipS + k);
  }
  return { input, bytes: { [sk.profile.digest]: skBytes, [bx.profile.digest]: boxBytes, ...(hf?.ok && hBytes ? { [hf.profile.digest]: hBytes } : {}) }, events };
}

const Z_UP_TO_Y_UP: Quat = qaxis([1, 0, 0], -Math.PI / 2);
const HIDDEN = 0.001;

/** The package's samples in time order, each with its show time (from its time code) and values by member. */
function samplesWithTimes(plan: ExportPlan) {
  return samplesOf(plan).map((s) => ({ ...s, t: timeOfCode(plan, s.code) }));
}

/** Whether two evaluated members are the same pose, to the last bits (or within `tol`). */
function sameMember(a: ReturnType<typeof evaluate>["members"][string], b: ReturnType<typeof evaluate>["members"][string], tol = { m: 1e-9, rad: 1e-9 }): string | null {
  if (a.shown !== b.shown) return "shown";
  if (dist(a.world.positionM, b.world.positionM) > tol.m || qangle(a.world.rotation, b.world.rotation) > tol.rad) return "root";
  const x = a.jointLocal, y = b.jointLocal;
  if (!x || !y) return !x === !y ? null : "joints";
  for (let j = 0; j < x.length; j++) {
    if (dist(x[j]!.positionM, y[j]!.positionM) > tol.m || qangle(x[j]!.rotation, y[j]!.rotation) > tol.rad) return `joint ${j}`;
  }
  return null;
}
/**
 * A jump: the two sides of an instant differ by more than the evaluator counts as one pose (SAME_SIDES in evaluate.ts).
 * A smaller step (a STEP key scaled by a move's blend weight a tick into the move) plays as a line over a frame, which
 * is within a millionth of a radian of it: far inside READBACK_TOLERANCE.
 */
const JUMP = { m: 1e-7, rad: 1e-6 };

export type Finding = { cause: "sample" | "visibility" | "unheld" | "readback" | "plan"; what: string };

/** What breaks the one-clock rules in a show planned for export (see the gate for the four checks). */
export function checkShow(show: Show): Finding[] {
  const { input } = show;
  const p = planExport(input, show.bytes);
  if (!p.ok) return [{ cause: "plan", what: p.message }];
  const plan = p.plan, out: Finding[] = [];
  const all = samplesWithTimes(plan);
  const ids = Object.keys(input.scene.members);
  // 1. Each sample is the evaluator at the sample's own time.
  for (const s of all) {
    const e = evaluate(input, s.t);
    for (const id of ids) {
      const b = s.baked.members[id]!;
      const want = e.members[id]!;
      const got = { ...want, shown: b.shown[s.k]!, world: b.world[s.k]!, jointLocal: b.jointLocal?.[s.k] };
      const off = sameMember(got as typeof want, want);
      if (off) { out.push({ cause: "sample", what: `${id} ${off} at code ${s.code} (${s.t.toFixed(6)} s)` }); break; }
    }
    if (out.length > 4) return out;
  }
  // Hold windows: two neighbouring samples one tick apart or closer, where a jump is written.
  const windows: [number, number][] = [];
  for (let i = 1; i < all.length; i++) if (all[i]!.t - all[i - 1]!.t <= 1 / TICKS + 1e-9) windows.push([all[i - 1]!.t, all[i]!.t]);
  const inWindow = (t: number) => windows.some(([a, b]) => t > a + 1e-12 && t < b - 1e-12);
  const heldAt = (t: number) => windows.some(([a, b]) => t >= a - 1e-9 && t <= b + 1e-9);
  const totalS = plan.baked.totalS;
  const ticks = new Set<number>();
  for (const t of [...show.events, totalS, ...Array.from({ length: Math.ceil(totalS * FPS) + 1 }, (_, k) => Math.min(k / FPS, totalS))]) {
    const k = Math.round(t * TICKS);
    for (let d = -3; d <= 3; d++) if (k + d >= 0 && k + d <= Math.round(totalS * TICKS)) ticks.add(k + d);
  }
  const codesAll = all.map((s) => s.code);
  for (const k of [...ticks].sort((x, y) => x - y)) {
    const t = Math.min(k / TICKS, totalS);
    const e = evaluate(input, t), o = evaluate(input, t, "out");
    // 3. A jump here must be held here.
    if (k > 0 && ids.some((id) => sameMember(o.members[id]!, e.members[id]!, JUMP) !== null) && !heldAt(t)) {
      const id = ids.find((x) => sameMember(o.members[x]!, e.members[x]!, JUMP) !== null)!;
      const x = o.members[id]!.jointLocal, y = e.members[id]!.jointLocal;
      const mag = x && y ? Math.max(...x.map((p, j) => qangle(p.rotation, y[j]!.rotation))) : -1;
      out.push({ cause: "unheld", what: `${id} jumps (${sameMember(o.members[id]!, e.members[id]!)}, ${mag.toExponential(2)} rad) at tick ${k} (${t.toFixed(6)} s) with no hold there` });
    }
    // 2. Visibility as a player joins the samples (a hidden member is scaled down; the scale is joined by a line).
    if (inWindow(t)) continue;
    const code = timeCodeOf(plan.baked.times, t);
    let lo = 0;
    while (lo + 1 < codesAll.length && codesAll[lo + 1]! <= code) lo++;
    const hi = Math.min(lo + 1, all.length - 1), f = all[hi]!.code > all[lo]!.code ? (code - all[lo]!.code) / (all[hi]!.code - all[lo]!.code) : 0;
    for (const id of ids) {
      const sc = (s: (typeof all)[number]) => (s.baked.members[id]!.shown[s.k] ? 1 : HIDDEN);
      const played = sc(all[lo]!) + (sc(all[hi]!) - sc(all[lo]!)) * f;
      const want = e.members[id]!.shown ? 1 : HIDDEN;
      if (Math.abs(played - want) > 1e-9) { out.push({ cause: "visibility", what: `${id} plays at scale ${played.toFixed(4)} at tick ${k} (${t.toFixed(6)} s) where the stage has it ${e.members[id]!.shown ? "shown" : "hidden"}` }); break; }
    }
    if (out.length > 8) return out;
  }
  // 4. The plan's own read-back, and a package that is the plan's samples joined.
  const q = readbackQuery(plan);
  const rb = expectedReadback(input, plan, q);
  for (const m of verifyReadback(input, plan, q, rb)) out.push({ cause: "readback", what: `its own expected read-back: ${m}` });
  const asWritten = structuredClone(rb) as Readback;
  for (const m of plan.data.members) {
    const got = asWritten.members[m.key]!;
    for (const code of q.between ?? []) {
      let lo = 0;
      while (lo + 1 < all.length && all[lo + 1]!.code <= code) lo++;
      const a = all[lo]!, b = all[Math.min(lo + 1, all.length - 1)]!, f = b.code > a.code ? (code - a.code) / (b.code - a.code) : 0;
      const wa = a.baked.members[m.id]!.world[a.k]!, wb = b.baked.members[m.id]!.world[b.k]!;
      const sa = a.baked.members[m.id]!.shown[a.k] ? 1 : HIDDEN, sb = b.baked.members[m.id]!.shown[b.k] ? 1 : HIDDEN;
      const x = got.between[String(code)]!;
      x.pos = [...lerp(wa.positionM, wb.positionM, f)] as [number, number, number];
      x.rot = [...qmul(slerp(wa.rotation, wb.rotation, f), Z_UP_TO_Y_UP)] as [number, number, number, number];
      x.scale = [sa + (sb - sa) * f, sa + (sb - sa) * f, sa + (sb - sa) * f];
    }
  }
  for (const m of verifyReadback(input, plan, q, asWritten)) out.push({ cause: "readback", what: `the package as written: ${m}` });
  return out;
}


/**
 * A hand-written show of the gate's cast (boxes a and b, the skeleton sk playing `clip` when given), one entry of
 * `tracks` per shot, for the fixed regressions. `events` are the show times the oracle looks closely around.
 */
export function showWith(durations: number[], tracks: Beat["tracks"][], events: number[], clip?: SkClip): Show {
  const shots: ShotInput[] = durations.map((durationS, i) => ({ id: `shot-${i}`, title: `Shot ${i}`, caption: "Things happen.", durationS, transition: "cut" }));
  const skBytes = makeSkeletonGlb(ANIMAL_JOINTS, ANIMAL_BOXES, clip ? [clip] : [], [0.7, 0.5, 0.3]);
  const sk = inspectGlb(skBytes);
  if (!sk.ok) throw new Error(sk.errors.join("; "));
  const boxBytes = makePropGlb([0.3, 0.5, 0.3], [0.9, 0.2, 0.2], false);
  const bx = inspectGlb(boxBytes);
  if (!bx.ok) throw new Error(bx.errors.join("; "));
  const model = (digest: string) => ({ kind: "model" as const, asset: { itemId: `item-${digest.slice(0, 6)}`, digest } });
  const members: Record<string, Member> = {
    a: { name: "A", role: "prop", source: model(bx.profile.digest), heightM: 0.012, initial: pose([0.03, 0, 0.03]), shown: true },
    b: { name: "B", role: "prop", source: model(bx.profile.digest), heightM: 0.012, initial: pose([-0.03, 0, 0.03]), shown: true },
    sk: { name: "Sk", role: "character", source: model(sk.profile.digest), heightM: 0.05, initial: pose([0, 0, -0.02]), shown: true },
  };
  const beats: Record<string, Beat> = Object.fromEntries(shots.map((s, i) => [s.id, { needs: [], tracks: tracks[i] ?? {}, holds: [] }]));
  const scene: SceneV1 = {
    version: 1, storyboardMakeId: MAKE_ID(21), card: { widthM: 0.127, heightM: 0.178 },
    viewer: { distanceM: 0.45, elevationDeg: 35, azimuthDeg: 0, sweepDeg: 40, verticalFovDeg: 50, aspect: 0.6 },
    members, beats,
  };
  const assets: Record<string, AssetProfile> = { [sk.profile.digest]: sk.profile, [bx.profile.digest]: bx.profile };
  const motion: Record<string, AssetMotion> = sk.motion ? { [sk.profile.digest]: sk.motion } : {};
  const input = build({ scene, shots, assets, motion });
  return { input, bytes: { [sk.profile.digest]: skBytes, [bx.profile.digest]: boxBytes }, events };
}
