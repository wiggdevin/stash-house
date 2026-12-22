// Typed edit operations. A batch applies against an expected revision, all or nothing, and returns its inverse.
// Inverses are plain "set" operations restoring every touched member, beat, card and viewer, so undo is exact.
import { quantizeUnit } from "./hash.ts";
import { isReservedKey } from "./schema.ts";
import { assertSnapshot, buildSnapshot } from "./snapshot.ts";
import type { Beat, Contact, Hold, Id, Member, Move, Need, PoseKey, SceneV1, Snapshot, Track, Viewer, VisibilityKey } from "./types.ts";

export type MemberPatch = Partial<Pick<Member, "name" | "role" | "source" | "heightM" | "initial" | "shown">>;

export type EditOp =
  | { op: "setMember"; id: Id; member: Member | null }
  | { op: "patchMember"; id: Id; patch: MemberPatch }
  | { op: "setBeat"; shotId: Id; beat: Beat | null }
  /** Shot duplicate: the new shot gets a deep copy of the source beat in the same transaction. */
  | { op: "cloneBeat"; fromShotId: Id; toShotId: Id }
  /** Insert a key, or replace the key at the same `at`. */
  | { op: "setKey"; shotId: Id; memberId: Id; key: PoseKey }
  | { op: "removeKey"; shotId: Id; memberId: Id; at: number }
  | { op: "setVisibility"; shotId: Id; memberId: Id; key: VisibilityKey }
  | { op: "removeVisibility"; shotId: Id; memberId: Id; at: number }
  | { op: "addMove"; shotId: Id; memberId: Id; move: Move }
  | { op: "removeMove"; shotId: Id; memberId: Id; index: number }
  | { op: "addHold"; shotId: Id; hold: Hold }
  | { op: "removeHold"; shotId: Id; index: number }
  | { op: "addNeed"; shotId: Id; need: Need }
  | { op: "removeNeed"; shotId: Id; index: number }
  | { op: "addContact"; shotId: Id; contact: Contact }
  | { op: "removeContact"; shotId: Id; index: number }
  | { op: "setViewer"; viewer: Viewer }
  | { op: "setCard"; card: SceneV1["card"] };

export const MAX_OPS_PER_BATCH = 256;

export type ApplyResult =
  /** The edited snapshot (same shots, assets and motion) and the batch that undoes the edit. */
  | { ok: true; snapshot: Snapshot; inverse: EditOp[] }
  | { ok: false; conflict: boolean; errors: string[] };

const clone = <T>(v: T): T => structuredClone(v);
const EMPTY_BEAT: Beat = { needs: [], tracks: {}, holds: [] };
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

type Draft = { members: Record<Id, Member>; beats: Record<Id, Beat>; card: SceneV1["card"]; viewer: Viewer };

function beatOf(d: Draft, shotId: Id): Beat & { needs: Need[]; holds: Hold[]; tracks: Record<Id, Track> } {
  if (!has(d.beats, shotId)) d.beats[shotId] = clone(EMPTY_BEAT);
  return d.beats[shotId] as Beat & { needs: Need[]; holds: Hold[]; tracks: Record<Id, Track> };
}
function trackOf(d: Draft, shotId: Id, memberId: Id): { poses?: PoseKey[]; visibility?: VisibilityKey[]; moves?: Move[] } {
  const b = beatOf(d, shotId);
  if (!has(b.tracks, memberId)) b.tracks[memberId] = {};
  return b.tracks[memberId] as { poses?: PoseKey[]; visibility?: VisibilityKey[]; moves?: Move[] };
}
function dropEmptyTrack(d: Draft, shotId: Id, memberId: Id) {
  const b = has(d.beats, shotId) ? d.beats[shotId]! : undefined;
  const t = b && has(b.tracks, memberId) ? b.tracks[memberId] : undefined;
  if (t && !t.poses?.length && !t.visibility?.length && !t.moves?.length) delete (d.beats[shotId]!.tracks as Record<Id, Track>)[memberId];
}
/** Authored times compare on the stored 1e-6 grid, so 0.5 and 0.5000000001 are the same key. */
const sameAt = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && quantizeUnit(a) === quantizeUnit(b);
function upsertAt<T extends { at: number }>(list: T[] | undefined, key: T): T[] {
  return [...(list ?? []).filter((k) => !sameAt(k.at, key.at)), key].sort((a, b) => a.at - b.at);
}
function removeAt<T>(list: T[] | undefined, index: number, what: string): T[] {
  if (!list || !Number.isInteger(index) || index < 0 || index >= list.length) throw new OpError(`${what} ${index} does not exist`);
  return list.filter((_, i) => i !== index);
}
class OpError extends Error {}

function applyOne(d: Draft, op: EditOp): void {
  // Ids are record keys in the draft: a reserved name would reach the prototype before validation could refuse it.
  for (const k of ["id", "shotId", "memberId", "fromShotId", "toShotId"] as const) {
    const v = (op as Partial<Record<typeof k, unknown>>)[k];
    if (v !== undefined && (typeof v !== "string" || isReservedKey(v))) throw new OpError(`"${String(v)}" cannot be used as an id`);
  }
  switch (op.op) {
    case "setMember":
      if (op.member === null) delete d.members[op.id];
      else d.members[op.id] = clone(op.member);
      return;
    case "patchMember": {
      const m = has(d.members, op.id) ? d.members[op.id] : undefined;
      if (!m) throw new OpError(`member "${op.id}" does not exist`);
      d.members[op.id] = { ...m, ...clone(op.patch) };
      return;
    }
    case "setBeat":
      if (op.beat === null) delete d.beats[op.shotId];
      else d.beats[op.shotId] = clone(op.beat);
      return;
    case "cloneBeat":
      if (has(d.beats, op.toShotId)) throw new OpError(`shot "${op.toShotId}" already has action`);
      if (has(d.beats, op.fromShotId)) d.beats[op.toShotId] = clone(d.beats[op.fromShotId]!);
      return;
    case "setKey": { const t = trackOf(d, op.shotId, op.memberId); t.poses = upsertAt(t.poses, clone(op.key)); return; }
    case "removeKey": {
      const t = trackOf(d, op.shotId, op.memberId);
      if (!t.poses?.some((k) => sameAt(k.at, op.at))) throw new OpError(`no key at ${op.at} for "${op.memberId}"`);
      t.poses = t.poses.filter((k) => !sameAt(k.at, op.at));
      if (!t.poses.length) delete t.poses;
      dropEmptyTrack(d, op.shotId, op.memberId);
      return;
    }
    case "setVisibility": { const t = trackOf(d, op.shotId, op.memberId); t.visibility = upsertAt(t.visibility, clone(op.key)); return; }
    case "removeVisibility": {
      const t = trackOf(d, op.shotId, op.memberId);
      if (!t.visibility?.some((k) => sameAt(k.at, op.at))) throw new OpError(`no visibility change at ${op.at} for "${op.memberId}"`);
      t.visibility = t.visibility.filter((k) => !sameAt(k.at, op.at));
      if (!t.visibility.length) delete t.visibility;
      dropEmptyTrack(d, op.shotId, op.memberId);
      return;
    }
    case "addMove": { const t = trackOf(d, op.shotId, op.memberId); t.moves = [...(t.moves ?? []), clone(op.move)].sort((a, b) => a.from - b.from); return; }
    case "removeMove": {
      const t = trackOf(d, op.shotId, op.memberId);
      t.moves = removeAt(t.moves, op.index, "move");
      if (!t.moves.length) delete t.moves;
      dropEmptyTrack(d, op.shotId, op.memberId);
      return;
    }
    case "addHold": { const b = beatOf(d, op.shotId); b.holds = [...b.holds, clone(op.hold)]; return; }
    case "removeHold": { const b = beatOf(d, op.shotId); b.holds = removeAt(b.holds, op.index, "hold"); return; }
    case "addNeed": { const b = beatOf(d, op.shotId); b.needs = [...b.needs, clone(op.need)]; return; }
    case "removeNeed": { const b = beatOf(d, op.shotId); b.needs = removeAt(b.needs, op.index, "need"); return; }
    case "addContact": { const b = beatOf(d, op.shotId); (b as { allowedContacts?: Contact[] }).allowedContacts = [...(b.allowedContacts ?? []), clone(op.contact)]; return; }
    case "removeContact": {
      const b = beatOf(d, op.shotId) as { allowedContacts?: Contact[] };
      b.allowedContacts = removeAt(b.allowedContacts, op.index, "allowed contact");
      if (!b.allowedContacts.length) delete b.allowedContacts;
      return;
    }
    case "setViewer": d.viewer = clone(op.viewer); return;
    case "setCard": d.card = clone(op.card); return;
    default: throw new OpError(`unknown operation "${(op as { op: string }).op}"`);
  }
}

/** Which parts of the scene an operation touches, for the inverse. */
function touches(op: EditOp): { members: Id[]; beats: Id[]; card?: true; viewer?: true } {
  switch (op.op) {
    case "setMember": case "patchMember": return { members: [op.id], beats: [] };
    case "setBeat": return { members: [], beats: [op.shotId] };
    case "cloneBeat": return { members: [], beats: [op.toShotId] };
    case "setViewer": return { members: [], beats: [], viewer: true };
    case "setCard": return { members: [], beats: [], card: true };
    default: return { members: [], beats: [op.shotId] };
  }
}

/**
 * Apply a batch. `expectedRevision` must equal the input's current revision (another edit landed first otherwise:
 * a conflict, nothing applied). The result must pass the full schema and reference checks and the size budget, or
 * nothing is applied. The inverse, applied to the result, restores the input scene exactly.
 */
export function applyOps(input: Snapshot, ops: readonly EditOp[], expectedRevision: string): ApplyResult {
  assertSnapshot(input);
  if (expectedRevision !== input.revision) return { ok: false, conflict: true, errors: ["the stage changed since this edit was prepared; reload and try again"] };
  if (ops.length === 0) return { ok: false, conflict: false, errors: ["no edits to apply"] };
  if (ops.length > MAX_OPS_PER_BATCH) return { ok: false, conflict: false, errors: [`at most ${MAX_OPS_PER_BATCH} edits at once`] };
  const before = input.scene;
  const d: Draft = { members: clone(before.members) as Record<Id, Member>, beats: clone(before.beats) as Record<Id, Beat>, card: clone(before.card), viewer: clone(before.viewer) };
  const tm = new Set<Id>(), tb = new Set<Id>();
  let card = false, viewer = false;
  try {
    ops.forEach((op, i) => {
      try { applyOne(d, op); } catch (e) { throw new OpError(`edit ${i + 1} (${op.op}): ${(e as Error).message}`); }
      const t = touches(op);
      t.members.forEach((x) => tm.add(x)); t.beats.forEach((x) => tb.add(x));
      card ||= !!t.card; viewer ||= !!t.viewer;
    });
  } catch (e) {
    if (e instanceof OpError) return { ok: false, conflict: false, errors: [e.message] };
    throw e;
  }
  const built = buildSnapshot({ scene: { ...before, members: d.members, beats: d.beats, card: d.card, viewer: d.viewer }, shots: input.shots, assets: input.catalog.assets, motion: input.catalog.motion });
  if (!built.ok) return { ok: false, conflict: false, errors: built.errors };
  const inverse: EditOp[] = [];
  // Beats first, then members: restoring a member never fails validation because beats referencing it are restored too.
  for (const id of [...tb].sort()) inverse.push({ op: "setBeat", shotId: id, beat: has(before.beats, id) ? clone(before.beats[id]!) : null });
  for (const id of [...tm].sort()) inverse.push({ op: "setMember", id, member: has(before.members, id) ? clone(before.members[id]!) : null });
  if (card) inverse.push({ op: "setCard", card: clone(before.card) });
  if (viewer) inverse.push({ op: "setViewer", viewer: clone(before.viewer) });
  return { ok: true, snapshot: built.snapshot, inverse };
}
