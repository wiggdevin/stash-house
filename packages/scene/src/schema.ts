// Runtime validation for SceneV1 with the authoring limits. parseScene never throws; it returns readable errors.
import { z } from "zod";
import { canonicalJson, utf8 } from "./hash.ts";
import type { SceneV1 } from "./types.ts";

export const LIMITS = {
  shots: 24,
  totalSeconds: 60,
  members: 32,
  /** Beats include orphans kept for undo, so the cap is above the shot cap. */
  beats: 64,
  keysPerTrack: 48,
  visibilityKeysPerTrack: 16,
  movesPerTrack: 16,
  holdsPerBeat: 32,
  needsPerBeat: 32,
  contactsPerBeat: 32,
  textChars: 120,
  nameChars: 80,
  serializedBytes: 200_000,
  positionM: 10,
  minHeightM: 0.005,
  maxHeightM: 5,
} as const;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const Id = z.string().regex(ID, "ids use letters, digits, - and _ (1 to 64)");
const fin = z.number().finite();
const Unit = fin.min(0).max(1);
const Coord = fin.min(-LIMITS.positionM).max(LIMITS.positionM);
const Vec3 = z.tuple([Coord, Coord, Coord]).readonly();
const Quat = z.tuple([fin, fin, fin, fin]).readonly().refine((q) => Math.abs(Math.hypot(q[0], q[1], q[2], q[3]) - 1) < 1e-3, "rotation must be a unit quaternion");
const Pose = z.object({ positionM: Vec3, rotation: Quat }).strict();
const Digest = z.string().regex(/^[a-f0-9]{64}$/, "digest must be 64 lowercase hex characters");
const AssetRef = z.object({ itemId: Id, digest: Digest }).strict();
const Color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "color must be #rrggbb");
const Hand = z.enum(["left", "right"]);

const spanOk = (s: { from: number; to: number }) => s.to > s.from;
const SPAN_MSG = { message: "a span must end after it starts", path: ["to"] };

const Source = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("empty") }).strict(),
  z.object({ kind: z.literal("picture"), asset: AssetRef }).strict(),
  z.object({ kind: z.literal("model"), asset: AssetRef }).strict(),
  z.object({ kind: z.literal("text"), text: z.string().min(1).max(LIMITS.textChars), color: Color }).strict(),
]);

const Member = z.object({
  name: z.string().min(1).max(LIMITS.nameChars),
  role: z.enum(["character", "prop", "set", "lettering"]),
  source: Source,
  heightM: fin.min(LIMITS.minHeightM).max(LIMITS.maxHeightM),
  initial: Pose,
  shown: z.boolean(),
}).strict();

const PoseKey = z.object({ at: Unit, positionM: Vec3, rotation: Quat }).strict();
const VisibilityKey = z.object({ at: Unit, shown: z.boolean() }).strict();
const span = { from: Unit, to: Unit };
const Move = z.discriminatedUnion("kind", [
  z.object({ ...span, kind: z.literal("idle") }).strict(),
  z.object({ ...span, kind: z.literal("walk") }).strict(),
  z.object({ ...span, kind: z.literal("wave"), hand: Hand }).strict(),
  z.object({ ...span, kind: z.literal("reach"), hand: Hand, targetId: Id }).strict(),
  z.object({ ...span, kind: z.literal("clip"), clipId: z.string().min(1).max(120) }).strict(),
]).refine(spanOk, SPAN_MSG);

const strictlyIncreasing = (xs: readonly { at: number }[]) => xs.every((k, i) => i === 0 || k.at > xs[i - 1]!.at);
const Track = z.object({
  poses: z.array(PoseKey).max(LIMITS.keysPerTrack).readonly().refine(strictlyIncreasing, "pose keys must be in time order with no two at the same time").optional(),
  visibility: z.array(VisibilityKey).max(LIMITS.visibilityKeysPerTrack).readonly().refine(strictlyIncreasing, "visibility keys must be in time order").optional(),
  moves: z.array(Move).max(LIMITS.movesPerTrack).readonly().optional(),
}).strict();

const Hold = z.object({ ...span, objectId: Id, holderId: Id, hand: Hand, offset: Pose }).strict().refine(spanOk, SPAN_MSG);

const Need = z.discriminatedUnion("kind", [
  z.object({ ...span, kind: z.literal("visible"), memberId: Id, expectedDigest: Digest.optional() }).strict(),
  z.object({ ...span, kind: z.literal("lettering"), memberId: Id, text: z.string().min(1).max(LIMITS.textChars) }).strict(),
  z.object({ ...span, kind: z.literal("handover"), objectId: Id, giverId: Id, receiverId: Id }).strict(),
  z.object({ ...span, kind: z.literal("supported"), memberId: Id, support: z.discriminatedUnion("kind", [z.object({ kind: z.literal("card") }).strict(), z.object({ kind: z.literal("member"), id: Id }).strict()]) }).strict(),
  z.object({ ...span, kind: z.literal("upright"), memberId: Id }).strict(),
  z.object({ ...span, kind: z.literal("distinguishable"), a: Id, b: Id }).strict(),
]).refine(spanOk, SPAN_MSG);

const Contact = z.object({ ...span, a: Id, b: Id }).strict().refine(spanOk, SPAN_MSG);

const Beat = z.object({
  needs: z.array(Need).max(LIMITS.needsPerBeat).readonly(),
  tracks: z.record(Id, Track),
  holds: z.array(Hold).max(LIMITS.holdsPerBeat).readonly(),
  allowedContacts: z.array(Contact).max(LIMITS.contactsPerBeat).readonly().optional(),
}).strict();

const Viewer = z.object({
  distanceM: fin.min(0.05).max(10),
  elevationDeg: fin.min(-10).max(89),
  azimuthDeg: fin.min(-180).max(180),
  sweepDeg: fin.min(0).max(180),
  verticalFovDeg: fin.min(10).max(120),
  aspect: fin.min(0.2).max(5),
}).strict();

export const SceneSchema = z.object({
  version: z.literal(1),
  storyboardMakeId: Id,
  card: z.object({ widthM: fin.min(0.02).max(2), heightM: fin.min(0.02).max(2), art: AssetRef.optional() }).strict(),
  viewer: Viewer,
  members: z.record(Id, Member).refine((m) => Object.keys(m).length <= LIMITS.members, `at most ${LIMITS.members} members`),
  beats: z.record(Id, Beat).refine((b) => Object.keys(b).length <= LIMITS.beats, `at most ${LIMITS.beats} beats, orphans included`),
}).strict();

export type ParseResult = { ok: true; scene: SceneV1 } | { ok: false; errors: string[] };

const where = (path: readonly PropertyKey[]): string => (path.length ? path.map(String).join(".") : "scene");

/** References between members, holds and needs, checked after the shape. Returns plain sentences. */
export function referenceErrors(scene: SceneV1): string[] {
  const errs: string[] = [];
  const m = scene.members;
  const has = (id: string) => Object.prototype.hasOwnProperty.call(m, id);
  for (const [shotId, beat] of Object.entries(scene.beats)) {
    for (const memberId of Object.keys(beat.tracks)) if (!has(memberId)) errs.push(`beats.${shotId}.tracks: no member "${memberId}"`);
    for (const [memberId, track] of Object.entries(beat.tracks)) for (const mv of track.moves ?? []) {
      if (mv.kind === "reach" && !has(mv.targetId)) errs.push(`beats.${shotId}.tracks.${memberId}: reach target "${mv.targetId}" is not a member`);
      if (mv.kind === "reach" && mv.targetId === memberId) errs.push(`beats.${shotId}.tracks.${memberId}: a member cannot reach for itself`);
    }
    beat.holds.forEach((h, i) => {
      const p = `beats.${shotId}.holds.${i}`;
      if (!has(h.objectId)) errs.push(`${p}: no member "${h.objectId}"`);
      if (!has(h.holderId)) errs.push(`${p}: no member "${h.holderId}"`);
      if (h.objectId === h.holderId) errs.push(`${p}: a member cannot hold itself`);
      if (has(h.holderId) && m[h.holderId]!.role !== "character") errs.push(`${p}: only characters hold things`);
      if (has(h.objectId) && m[h.objectId]!.role === "character") errs.push(`${p}: characters cannot be held`);
    });
    // One holder per object at a time; touching holds (a handover) are fine, the later hold owns the shared instant.
    const byObject = new Map<string, { from: number; to: number }[]>();
    for (const h of beat.holds) byObject.set(h.objectId, [...(byObject.get(h.objectId) ?? []), h]);
    for (const [obj, hs] of byObject) {
      const sorted = [...hs].sort((a, b) => a.from - b.from);
      for (let i = 1; i < sorted.length; i++) if (sorted[i]!.from < sorted[i - 1]!.to) errs.push(`beats.${shotId}.holds: "${obj}" is held twice at once`);
    }
    for (const c of beat.allowedContacts ?? []) for (const id of [c.a, c.b]) if (!has(id)) errs.push(`beats.${shotId}.allowedContacts: no member "${id}"`);
    // Needs may name members that do not exist yet: that is the "missing prop" the checks report, not a parse error.
  }
  return errs;
}

export function parseScene(json: unknown): ParseResult {
  const r = SceneSchema.safeParse(json);
  if (!r.success) return { ok: false, errors: r.error.issues.slice(0, 20).map((i) => `${where(i.path)}: ${i.message}`) };
  const scene = r.data as SceneV1;
  const errors = referenceErrors(scene);
  const bytes = sceneBytes(scene);
  if (bytes > LIMITS.serializedBytes) errors.push(`scene: ${bytes} bytes is over the ${LIMITS.serializedBytes} byte limit`);
  return errors.length ? { ok: false, errors } : { ok: true, scene };
}

/** UTF-8 size of the canonical serialization, the number the authoring budget is measured on. */
export const sceneBytes = (scene: SceneV1): number => utf8(canonicalJson(scene)).length;
