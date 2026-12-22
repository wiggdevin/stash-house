// The one constructor of an evaluation snapshot. It validates and normalises the scene, validates the shot snapshot,
// resolves the asset profiles and motion the scene uses, checks the motion, computes the revision and freezes a
// private deep copy. evaluate, check and export accept only its result.
import { z } from "zod";
import { normalizeJson } from "./hash.ts";
import { fingerprint, usedDigests } from "./revision.ts";
import { topoOrder } from "./rig.ts";
import { EXTERNAL_IDS, LIMITS, parseScene, reservedKeyPath, ShotId } from "./schema.ts";
import { buildTimeline } from "./timeline.ts";
import type { AssetMotion, AssetProfile, ClipSamples, ShotInput, Snapshot } from "./types.ts";

export type SnapshotSource = {
  /** The stored scene, as parsed JSON. */
  scene: unknown;
  /** The storyboard's ordered shots. */
  shots: unknown;
  /** Asset profiles by digest, from GLB intake. Extra entries are ignored. */
  assets?: Readonly<Record<string, AssetProfile>>;
  /** Clip samples by digest, from GLB intake. Extra entries are ignored. */
  motion?: Readonly<Record<string, AssetMotion>>;
};
export type SnapshotResult = { ok: true; snapshot: Snapshot } | { ok: false; errors: string[] };

const ShotSchema = z.object({
  id: ShotId,
  title: z.string().max(EXTERNAL_IDS.shotTitleChars, `shot titles are at most ${EXTERNAL_IDS.shotTitleChars} characters`),
  caption: z.string().max(EXTERNAL_IDS.shotCaptionChars, `shot captions are at most ${EXTERNAL_IDS.shotCaptionChars} characters`),
  durationS: z.number().finite().min(EXTERNAL_IDS.shotMinS, `a shot lasts at least ${EXTERNAL_IDS.shotMinS} s`).max(EXTERNAL_IDS.shotMaxS, `a shot lasts at most ${EXTERNAL_IDS.shotMaxS} s`),
  transition: z.enum(["cut", "fade"]),
}).strict();
const ShotsSchema = z.array(ShotSchema).max(LIMITS.shots, `at most ${LIMITS.shots} shots`);

const built = new WeakSet<object>();

/** Throws unless the value came from buildSnapshot. Every entry point of evaluate, check and export calls it. */
export function assertSnapshot(value: unknown): asserts value is Snapshot {
  if (typeof value !== "object" || value === null || !built.has(value)) throw new TypeError("pass a snapshot made by buildSnapshot");
}
export const isSnapshot = (value: unknown): value is Snapshot => typeof value === "object" && value !== null && built.has(value);

const finite = (xs: readonly unknown[]) => xs.every((x) => typeof x === "number" && Number.isFinite(x));
const isPose = (p: unknown) => !!p && typeof p === "object" && Array.isArray((p as { positionM?: unknown }).positionM) && (p as { positionM: unknown[] }).positionM.length === 3 && finite((p as { positionM: unknown[] }).positionM)
  && Array.isArray((p as { rotation?: unknown }).rotation) && (p as { rotation: unknown[] }).rotation.length === 4 && finite((p as { rotation: unknown[] }).rotation);

/** What the evaluator relies on in a profile. Profiles come from GLB intake; this catches one that was damaged on the way. */
function profileErrors(d: string, p: AssetProfile): string[] {
  const e: string[] = [];
  const at = `asset ${d.slice(0, 12)}`;
  if (p.digest !== d) return [`${at}: the profile belongs to another file (filed under the wrong digest)`];
  if (!(p.nativeHeight > 0) || !Number.isFinite(p.nativeHeight)) e.push(`${at}: the model has no usable height`);
  if (!isPose(p.modelToMember)) e.push(`${at}: the model placement is malformed`);
  if (!Array.isArray(p.supportPoints) || !p.supportPoints.every((v) => Array.isArray(v) && v.length === 3 && finite(v))) e.push(`${at}: the support points are malformed`);
  if (!Array.isArray(p.clipIds) || !p.clipIds.every((c) => typeof c === "string")) e.push(`${at}: the clip list is malformed`);
  if (p.rig?.status === "ready") {
    const r = p.rig.rig, n = r.joints.length;
    const inRange = (j: number) => Number.isInteger(j) && j >= 0 && j < n;
    if (!topoOrder(r.joints.map((j) => j.parent)) || !r.joints.every((j) => isPose(j.restLocal) && Number.isFinite(j.scale) && j.scale > 0)) e.push(`${at}: the skeleton is malformed`);
    const limbs = [r.arms.left, r.arms.right, r.legs.left, r.legs.right];
    if (!inRange(r.pelvis) || !limbs.every((l) => inRange(l.upper) && inRange(l.lower) && inRange(l.end) && finite(l.bendHint))) e.push(`${at}: the skeleton's limbs point at joints that do not exist`);
    if (!isPose(r.handSockets.left) || !isPose(r.handSockets.right)) e.push(`${at}: the hand sockets are malformed`);
    if (!(r.stride > 0) || !(r.maxStride >= r.stride)) e.push(`${at}: the stride is malformed`);
  }
  return e;
}

/** Clip samples are evaluation input built at intake: a clip that does not match its own frame count is refused. */
function clipErrors(at: string, cs: ClipSamples): string[] {
  const run = (a: readonly number[] | undefined, n: number) => a === undefined || (Array.isArray(a) && a.length === n && finite(a));
  if (typeof cs.id !== "string" || !cs.id) return [`${at}: a clip has no name`];
  const where = `${at} clip "${cs.id}"`;
  if (cs.fps !== 24) return [`${where}: samples must be at 24 fps`];
  if (!Number.isInteger(cs.frames) || cs.frames < 2) return [`${where}: needs at least two frames`];
  if (!Number.isFinite(cs.durationS) || cs.durationS <= 0 || Math.abs(cs.durationS * 24 - (cs.frames - 1)) > 1 + 1e-6) return [`${where}: its length does not match its frame count`];
  for (const j of cs.joints) {
    if (typeof j.joint !== "string") return [`${where}: a channel has no joint name`];
    if (!run(j.rotation, 4 * cs.frames) || !run(j.translation, 3 * cs.frames)) return [`${where}: the samples for "${j.joint}" do not match the frame count or are not numbers`];
  }
  return [];
}

export function buildSnapshot(src: SnapshotSource): SnapshotResult {
  const parsed = parseScene(src.scene);
  if (!parsed.ok) return parsed;
  const scene = parsed.scene;
  const reserved = reservedKeyPath(src.shots, ["shots"]);
  if (reserved) return { ok: false, errors: [`${reserved}: this name is reserved; pick another`] };
  const sh = ShotsSchema.safeParse(src.shots);
  if (!sh.success) return { ok: false, errors: sh.error.issues.slice(0, 20).map((i) => `shots${i.path.length ? `.${i.path.map(String).join(".")}` : ""}: ${i.message}`) };
  const shots = normalizeJson(sh.data) as ShotInput[];
  const tl = buildTimeline(scene, shots);
  if (!tl.ok) return tl;

  const errors: string[] = [];
  const assets: Record<string, AssetProfile> = {};
  const motion: Record<string, AssetMotion> = {};
  for (const d of usedDigests(scene)) {
    const p = src.assets && Object.prototype.hasOwnProperty.call(src.assets, d) ? src.assets[d] : undefined;
    if (p) {
      const pe = profileErrors(d, p);
      if (pe.length) { errors.push(...pe); continue; }
      assets[d] = structuredClone(p);
    }
    const mo = src.motion && Object.prototype.hasOwnProperty.call(src.motion, d) ? src.motion[d] : undefined;
    if (!mo) continue;
    const at = `motion for asset ${d.slice(0, 12)}`;
    if (mo.digest !== d) { errors.push(`${at}: the samples belong to another file`); continue; }
    if (!p) { errors.push(`${at}: there is no profile for the file these samples belong to`); continue; }
    if (!Array.isArray(mo.clips) || !mo.clips.every((c) => c && typeof c === "object" && Array.isArray(c.joints))) { errors.push(`${at}: the clip list is malformed`); continue; }
    const seen = new Set<string>();
    for (const cs of mo.clips) {
      errors.push(...clipErrors(at, cs));
      if (seen.has(cs.id)) errors.push(`${at}: two clips are called "${cs.id}"`);
      seen.add(cs.id);
    }
    // Clips the profile does not list cannot play: they are left out rather than stored.
    motion[d] = { digest: d, clips: structuredClone(mo.clips.filter((c) => p.clipIds.includes(c.id))) };
  }
  if (errors.length) return { ok: false, errors: errors.slice(0, 20) };

  const revision = fingerprint(scene, shots, assets, motion);
  const snap = deepFreeze({ scene, shots, assets, motion, revision, sceneJson: parsed.json, sceneBytes: parsed.bytes }) as unknown as Snapshot;
  built.add(snap);
  return { ok: true, snapshot: snap };
}

/** Freeze a value and everything reachable from it. Typed arrays cannot be frozen and are not used in snapshots. */
export function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}
