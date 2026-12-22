// Runtime validation for SceneV1 with the authoring limits. parseScene never throws; it returns readable errors.
// The parsed scene is normalised: local times sit on the 1e-6 grid, every other number on the 1e-9 grid, so the
// stored form, the hashed form and the evaluated values are the same numbers.
import { z } from "zod";
import { canonicalJson, normalizeInput, normalizeJson, quantizeUnit, utf8 } from "./hash.ts";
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
  /** Measured on the exact stored bytes: the canonical JSON of the normalised scene (see serializeScene). */
  serializedBytes: 200_000,
  positionM: 10,
  minHeightM: 0.005,
  maxHeightM: 5,
} as const;

/**
 * Ids owned by other schemas, mirrored here (packages/schema is not a dependency of this package): a storyboard make
 * id (maker/makes.ts MAKE_ID_PATTERN), frame ids used as shot ids (maker/shared.ts nodeId: 1 to 100 characters),
 * library item ids (maker/shared.ts itemId: 1 to 200 characters), shot durations (maker/nodes.ts ShotDurationSchema),
 * frame names used as shot titles (200 characters) and shot captions (300 characters). test/schema.conformance.test.ts
 * checks every mirrored value against packages/schema.
 */
export const EXTERNAL_IDS = {
  makeId: /^m_[0-9a-f]{32}$/,
  shotIdChars: 100,
  itemIdChars: 200,
  shotTitleChars: 200,
  shotCaptionChars: 300,
  shotMinS: 0.5,
  shotMaxS: 15,
} as const;

/** Keys that would reach the object prototype if a record were ever built by assignment. Refused everywhere. */
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const notReserved = (k: string) => !RESERVED.has(k);
export const isReservedKey = (k: string): boolean => RESERVED.has(k);
const RESERVED_MSG = "this name is reserved; pick another";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Member ids are ours: strict. */
const Id = z.string().regex(ID, "ids use letters, digits, - and _ (1 to 64)").refine(notReserved, RESERVED_MSG);
/** Shot (storyboard frame) ids follow the storyboard's own limits. */
export const ShotId = z.string().min(1, "a shot id cannot be empty").max(EXTERNAL_IDS.shotIdChars, `shot ids are at most ${EXTERNAL_IDS.shotIdChars} characters`).refine(notReserved, RESERVED_MSG);
const ItemId = z.string().min(1, "an item id cannot be empty").max(EXTERNAL_IDS.itemIdChars, `item ids are at most ${EXTERNAL_IDS.itemIdChars} characters`);
const MakeId = z.string().regex(EXTERNAL_IDS.makeId, "the storyboard id must look like m_ followed by 32 hex characters");
const fin = z.number().finite();
/** Local beat time, quantised to the authored grid before any span or order rule sees it. */
const Unit = fin.min(0).max(1).transform(quantizeUnit);
const Coord = fin.min(-LIMITS.positionM).max(LIMITS.positionM);
const Vec3 = z.tuple([Coord, Coord, Coord]).readonly();
/**
 * Within 1e-3 of unit length is accepted, then stored normalised. A rotation already unit to within the 1e-9 storage
 * grid (at most 2e-9 off) is kept as it is, so parsing the stored form again changes nothing: a fixed point.
 */
const Quat = z.tuple([fin, fin, fin, fin]).readonly().refine((q) => Math.abs(Math.hypot(q[0], q[1], q[2], q[3]) - 1) < 1e-3, "rotation must be a unit quaternion")
  .transform((q) => {
    const n = Math.hypot(q[0], q[1], q[2], q[3]);
    return Math.abs(n - 1) <= 2e-9 ? q : ([q[0] / n, q[1] / n, q[2] / n, q[3] / n] as const);
  });
const Pose = z.object({ positionM: Vec3, rotation: Quat }).strict();
const Digest = z.string().regex(/^[a-f0-9]{64}$/, "digest must be 64 lowercase hex characters");
const AssetRef = z.object({ itemId: ItemId, digest: Digest }).strict();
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

const Hold = z.object({ ...span, objectId: Id, holderId: Id, hand: Hand, offset: Pose.optional() }).strict().refine(spanOk, SPAN_MSG);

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
  storyboardMakeId: MakeId,
  card: z.object({ widthM: fin.min(0.02).max(2), heightM: fin.min(0.02).max(2), art: AssetRef.optional() }).strict(),
  viewer: Viewer,
  members: z.record(Id, Member).refine((m) => Object.keys(m).length <= LIMITS.members, `at most ${LIMITS.members} members`),
  beats: z.record(ShotId, Beat).refine((b) => Object.keys(b).length <= LIMITS.beats, `at most ${LIMITS.beats} beats, orphans included`),
}).strict();

export type ParseResult = { ok: true; scene: SceneV1; json: string; bytes: number } | { ok: false; errors: string[] };

const where = (path: readonly PropertyKey[]): string => (path.length ? path.map(String).join(".") : "scene");
const BASE_MOVES = new Set(["idle", "walk", "clip"]);
const overlaps = (a: { from: number; to: number }, b: { from: number; to: number }) => a.from < b.to && b.from < a.to;
type Side = "in" | "out";
/** Half-open spans own their start ("in"); the instant just before a boundary is the "out" side, which owns the end. */
const coversAt = (s: { from: number; to: number }, u: number, side: Side) => (side === "in" ? (s.from <= u && u < s.to) || (u === 1 && s.to === 1) : s.from < u && u <= s.to);

/** References between members, holds, moves and needs, checked after the shape. Returns plain sentences. */
export function referenceErrors(scene: SceneV1): string[] {
  const errs: string[] = [];
  const m = scene.members;
  const has = (id: string) => Object.prototype.hasOwnProperty.call(m, id);
  const isChar = (id: string) => has(id) && m[id]!.role === "character";
  for (const [shotId, beat] of Object.entries(scene.beats)) {
    const at = `beats.${shotId}`;
    for (const memberId of Object.keys(beat.tracks)) if (!has(memberId)) errs.push(`${at}.tracks: no member "${memberId}"`);
    for (const [memberId, track] of Object.entries(beat.tracks)) {
      const moves = track.moves ?? [];
      for (const mv of moves) {
        if (mv.kind === "reach" && !has(mv.targetId)) errs.push(`${at}.tracks.${memberId}: reach target "${mv.targetId}" is not a member`);
        if (mv.kind === "reach" && mv.targetId === memberId) errs.push(`${at}.tracks.${memberId}: a member cannot reach for itself`);
      }
      // One base move at a time (idle, walk or clip) and one overlay per hand (reach or wave).
      for (let a = 0; a < moves.length; a++) for (let b = a + 1; b < moves.length; b++) {
        const x = moves[a]!, y = moves[b]!;
        if (!overlaps(x, y)) continue;
        const bothBase = BASE_MOVES.has(x.kind) && BASE_MOVES.has(y.kind);
        const sameHand = !BASE_MOVES.has(x.kind) && !BASE_MOVES.has(y.kind) && (x as { hand: string }).hand === (y as { hand: string }).hand;
        if (bothBase) errs.push(`${at}.tracks.${memberId}: the ${x.kind} and the ${y.kind} overlap; a member does one of idle, walk or clip at a time`);
        if (sameHand) errs.push(`${at}.tracks.${memberId}: the ${x.kind} and the ${y.kind} with the ${(x as { hand: string }).hand} hand overlap; one reach or wave per hand at a time`);
      }
    }
    beat.holds.forEach((h, i) => {
      const p = `${at}.holds.${i}`;
      if (!has(h.objectId)) errs.push(`${p}: no member "${h.objectId}"`);
      if (!has(h.holderId)) errs.push(`${p}: no member "${h.holderId}"`);
      if (h.objectId === h.holderId) errs.push(`${p}: a member cannot hold itself`);
      if (has(h.holderId) && m[h.holderId]!.role !== "character") errs.push(`${p}: only characters hold things`);
      if (has(h.objectId) && m[h.objectId]!.role === "character") errs.push(`${p}: characters cannot be held`);
      const giver = beat.holds.find((g) => g !== h && g.objectId === h.objectId && g.to === h.from);
      if (giver && giver.holderId === h.holderId) errs.push(`${p}: "${h.holderId}" would hand "${h.objectId}" to itself; make the first hold longer instead`);
      // Only a handover can work out its own offset: from where the giver's hand holds the object at that instant.
      if (!h.offset && !giver) errs.push(`${p}: a hold needs an offset unless it takes the object straight from another hand`);
    });
    // One holder per object at a time; touching holds (a handover) are fine, the later hold owns the shared instant.
    const byObject = new Map<string, { from: number; to: number }[]>();
    for (const h of beat.holds) byObject.set(h.objectId, [...(byObject.get(h.objectId) ?? []), h]);
    for (const [obj, hs] of byObject) {
      const sorted = [...hs].sort((a, b) => a.from - b.from);
      for (let i = 1; i < sorted.length; i++) if (sorted[i]!.from < sorted[i - 1]!.to) errs.push(`${at}.holds: "${obj}" is held twice at once`);
    }
    // One object per hand at a time.
    for (let a = 0; a < beat.holds.length; a++) for (let b = a + 1; b < beat.holds.length; b++) {
      const x = beat.holds[a]!, y = beat.holds[b]!;
      if (x.holderId === y.holderId && x.hand === y.hand && overlaps(x, y)) errs.push(`${at}.holds: "${x.holderId}" holds two things in the ${x.hand} hand at once`);
    }
    // A member cannot reach for something it is holding at that moment.
    for (const [memberId, track] of Object.entries(beat.tracks)) for (const mv of track.moves ?? []) {
      if (mv.kind !== "reach") continue;
      if (beat.holds.some((h) => h.objectId === mv.targetId && h.holderId === memberId && overlaps(h, mv))) errs.push(`${at}.tracks.${memberId}: "${memberId}" cannot reach for "${mv.targetId}" while holding it`);
    }
    for (const c of beat.allowedContacts ?? []) for (const id of [c.a, c.b]) if (!has(id)) errs.push(`${at}.allowedContacts: no member "${id}"`);
    if (!errs.length) errs.push(...cycleErrors(at, beat, isChar));
    // Needs may name members that do not exist yet: that is the "missing prop" the checks report, not a parse error.
  }
  return errs;
}

/**
 * Who waits for whom. A hand reaching for an object someone else holds needs that holder's hand first. If two members
 * wait on each other at the same instant, no order of evaluation exists: refuse it here, so evaluation never fails.
 * Membership only changes at span edges, so checking every edge on both sides and every gap between edges is complete.
 */
function cycleErrors(at: string, beat: SceneV1["beats"][string], isChar: (id: string) => boolean): string[] {
  const edgesU = new Set<number>([0, 1]);
  for (const t of Object.values(beat.tracks)) for (const mv of t.moves ?? []) { edgesU.add(mv.from); edgesU.add(mv.to); }
  for (const h of beat.holds) { edgesU.add(h.from); edgesU.add(h.to); }
  const sorted = [...edgesU].sort((a, b) => a - b);
  const probes: [number, Side][] = [];
  sorted.forEach((u, k) => {
    probes.push([u, "in"]);
    if (u > 0) probes.push([u, "out"]);
    if (k + 1 < sorted.length) probes.push([(u + sorted[k + 1]!) / 2, "in"]);
  });
  for (const [u, side] of probes) {
    const waits = new Map<string, string[]>();
    for (const [memberId, track] of Object.entries(beat.tracks)) for (const mv of track.moves ?? []) {
      if (mv.kind !== "reach" || !coversAt(mv, u, side) || isChar(mv.targetId)) continue;
      const h = beat.holds.find((x) => x.objectId === mv.targetId && coversAt(x, u, side));
      if (h && h.holderId !== memberId) waits.set(memberId, [...(waits.get(memberId) ?? []), h.holderId]);
    }
    const state = new Map<string, 1 | 2>();
    const path: string[] = [];
    const visit = (n: string): string[] | null => {
      state.set(n, 1); path.push(n);
      for (const next of waits.get(n) ?? []) {
        if (state.get(next) === 1) return [...path.slice(path.indexOf(next)), next];
        if (!state.has(next)) { const c = visit(next); if (c) return c; }
      }
      state.set(n, 2); path.pop();
      return null;
    };
    for (const n of [...waits.keys()].sort()) {
      if (state.has(n)) continue;
      const c = visit(n);
      if (c) return [`${at}: ${c.map((x) => `"${x}"`).join(" waits for ")} at ${u.toFixed(3)} of the shot; each reaches for something the next one holds, so no one can move first`];
    }
  }
  return [];
}

/** The path of the first own key anywhere in a JSON value that is a reserved name, or null. Parsers drop or reinterpret
 * these keys (an own "__proto__" becomes a prototype), so they are refused before parsing rather than lost silently. */
export function reservedKeyPath(json: unknown, path: (string | number)[] = [], depth = 0): string | null {
  if (!json || typeof json !== "object" || depth > 64) return null;
  for (const k of Object.keys(json)) {
    if (RESERVED.has(k)) return where([...path, k]);
    const found = reservedKeyPath((json as Record<string, unknown>)[k], [...path, Array.isArray(json) ? Number(k) : k], depth + 1);
    if (found) return found;
  }
  return null;
}

export function parseScene(json: unknown): ParseResult {
  const reserved = reservedKeyPath(json);
  if (reserved) return { ok: false, errors: [`${reserved}: ${RESERVED_MSG}`] };
  // Checked on the stored grid, so what is accepted is what rebuilds from the stored form.
  const n = normalizeInput(json);
  if (!n.ok) return { ok: false, errors: ["scene: the scene is not plain data"] };
  const r = SceneSchema.safeParse(n.value);
  if (!r.success) return { ok: false, errors: r.error.issues.slice(0, 20).map((i) => `${where(i.path)}: ${i.message}`) };
  const scene = normalizeJson(r.data) as SceneV1;
  // Size first: an over-size scene is refused before the reference checks spend time on it.
  const text = serializeScene(scene);
  const bytes = utf8(text).length;
  if (bytes > LIMITS.serializedBytes) return { ok: false, errors: [`scene: ${bytes} bytes is over the ${LIMITS.serializedBytes} byte limit`] };
  const errors = referenceErrors(scene);
  return errors.length ? { ok: false, errors } : { ok: true, scene, json: text, bytes };
}

/** The stored form of a parsed scene: canonical JSON (sorted keys, normalised numbers). Store exactly these bytes. */
export const serializeScene = (scene: SceneV1): string => canonicalJson(scene);
/** UTF-8 size of the stored form of a parsed scene: the number the 200,000 byte budget is measured on. */
export const sceneBytes = (scene: SceneV1): number => utf8(serializeScene(scene)).length;
