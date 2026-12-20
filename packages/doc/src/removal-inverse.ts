import * as Y from "yjs";
import { CanvasItemNodeSchema, CanvasSectionSchema, FRAME_CHILDREN_MAX, isNativeNodeType } from "@stash/schema";
import { assertOrigin, docInternals, getNodeSnapshots, root, type NodeSnapshot, type OpOrigin } from "./ops.ts";
import { RESTORE_BASIS_KEY, restoreBasis } from "./exact-writes.ts";
import { arts, groupAbove, groupExtent, parentIndex, secs } from "./group-bounds.ts";
import { entityProblem, updateProblem, type UpdateCheckOptions } from "./validate.ts";

const { tx, put, touch, writeMembership } = docInternals;
type Json = Record<string, any>;
type MapName = "artboards" | "sections";

export const NODE_REMOVAL_INVERSE_KIND = "canvas-node-removal" as const;
export const NODE_REMOVAL_INVERSE_VERSION = 1 as const;
/** The box an auto-fit refit writes on a group. */
export interface RemovalBox { left: number; top: number; width: number; height: number; scaleX: number; scaleY: number }
/** A node's own placement, which an exact restore of its group or its children depends on. */
export interface RemovalMemberBox extends RemovalBox { angle: number }
/** The space a member takes in its group's fit: its own box with the frame layers or attached parts that count with it. */
export interface RemovalExtent { x0: number; y0: number; x1: number; y1: number }
/**
 * A group member that the removal of its group left at the top level. `ref` is the Yjs id of the
 * member's map and `sum` a digest of its data right after the removal: either tells the same member
 * (or an identical copy put back by another undo) from a different node at the same id. `key` is a
 * digest of what the node shows (type, library item, part): it must match as well, so a node that
 * kept its map but now shows another item counts as a different node. `reach` is the member's extent
 * with its layers or attached parts: the group's box is restored as it was, so it must still fit.
 */
export interface RemovalUnparented { id: string; sectionId: string; locked: boolean; ref: string; sum: string; key: string; box: RemovalMemberBox; reach: RemovalExtent }
/**
 * A node that outlived the removal and that the restore relies on: the parent of a removed node and
 * every live ancestor above it (a grouped frame's group, a part's item and its group), each with its
 * own parentId, lock, identity and box right after the removal. A group also keeps `before`, its box
 * before the removal (equal to `box` when the removal did not refit it); the restore writes it back.
 * A group also keeps `reach`, the space its remaining members took right after the removal (null when
 * none remained): `before` is written back only while they still take exactly that space. And it keeps
 * `reachBefore`, the space its members took before the removal, which is the space they take once this
 * record is restored: a repeat counts as already restored only while they still take it (a peer that
 * moved or added a member while the first restore ran leaves `before` on a group that no longer fits).
 * `map: null` records a parent that was already gone when the removal ran; the restore keeps that
 * dangling reference only while nothing lives there.
 */
export interface RemovalContainer {
  id: string; map: MapName | null; parentId: string | null; locked: boolean;
  ref: string | null; sum: string | null; key: string | null;
  box: RemovalMemberBox | null; before: RemovalBox | null; reach: RemovalExtent | null; reachBefore: RemovalExtent | null;
}
/**
 * The member list of a removed group, kept apart from `unparented` as independent evidence of it: `members`
 * names every member the group let go of. A record whose `unparented` entries do not match it exactly
 * (an entry lost or added, or tied to another group) is refused.
 */
export interface RemovalGroup { id: string; members: string[] }
/**
 * A removed node as it was right before the removal, with `ref`, the Yjs id of its map then. The removal deletes that
 * map, so it stays the last thing written at the node's id until someone writes there again: a restore that finds
 * anything later there (a restore that was itself removed again) knows the id has a history this record never saw.
 */
export interface RemovedNode extends NodeSnapshot { ref: string }
/**
 * Plain JSON that undoes one removal, also on a reloaded document: the exact pre-removal
 * data of every removed node (ids, order keys, parents, locks, parts, layers, card rows),
 * the group members the removal let go of and every surviving node the restore relies on.
 */
export interface NodeRemovalInverse {
  kind: typeof NODE_REMOVAL_INVERSE_KIND;
  version: typeof NODE_REMOVAL_INVERSE_VERSION;
  removed: string[];
  cascaded: string[];
  nodes: RemovedNode[];
  unparented: RemovalUnparented[];
  containers: RemovalContainer[];
  /** One entry per removed group, the members it let go of (see RemovalGroup). */
  groups: RemovalGroup[];
  /**
   * A digest of every other field, taken when the removal was recorded. A record that lost or changed any
   * entry (a node, a member, a container) no longer matches it and is refused. It detects loss and edits
   * by mistake, not forgery: it is not a signature.
   */
  sum: string;
}
export type NodeRestoreConflictCode =
  | "invalid" | "node-exists" | "node-removed-again" | "parent-missing" | "parent-replaced" | "parent-locked" | "parent-changed" | "group-changed" | "frame-full"
  | "member-missing" | "member-replaced" | "member-moved" | "member-changed" | "member-locked" | "member-joined" | "rejected";
export interface NodeRestoreConflict { code: NodeRestoreConflictCode; id: string; detail: string }
export interface RestoreRemovedNodesOptions { gate?: UpdateCheckOptions }
export type RestoreRemovedNodesPreview =
  | { status: "ready"; restore: string[]; reparent: string[] }
  | { status: "already-restored" }
  | { status: "refused"; conflicts: NodeRestoreConflict[] };
export type RestoreRemovedNodesResult =
  | { status: "restored" | "already-restored"; restored: string[]; reparented: string[] }
  | { status: "refused"; conflicts: NodeRestoreConflict[] };

const BOX_KEYS = ["left", "top", "width", "height", "scaleX", "scaleY"] as const;
const MEMBER_BOX_KEYS = [...BOX_KEYS, "angle"] as const;
const EXTENT_KEYS = ["x0", "y0", "x1", "y1"] as const;
const REACH = "\u0000reach";
/** A member's extent as groupExtent counts it (its box, a frame's layers, an item's attached parts). */
function reachOf(doc: Y.Doc, id: string, index: Map<string, string[]>): RemovalExtent {
  index.set(REACH, [id]);
  try { return groupExtent(doc, REACH, index) ?? { x0: 0, y0: 0, x1: 0, y1: 0 }; } finally { index.delete(REACH); }
}
const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const live = (doc: Y.Doc, map: MapName, id: string): Y.Map<unknown> | undefined => {
  const m = doc.getMap(map).get(id);
  return m instanceof Y.Map ? m : undefined;
};
const liveAny = (doc: Y.Doc, id: string) => live(doc, "artboards", id) ?? live(doc, "sections", id);
const mapOf = (doc: Y.Doc, id: string): MapName | null => (live(doc, "sections", id) ? "sections" : live(doc, "artboards", id) ? "artboards" : null);
const refOf = (m: Y.Map<unknown>): string => {
  const id = (m as unknown as { _item?: { id: { client: number; clock: number } } | null })._item?.id;
  return id ? `${id.client}:${id.clock}` : "";
};
/** The Yjs id of the last clock a struct spans: deleted structs of one client can merge, so the first clock may be older. */
const lastRefOf = (item: { id: { client: number; clock: number }; length: number }): string => `${item.id.client}:${item.id.clock + item.length - 1}`;
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
/** A 53-bit digest of canonical JSON: a change detector, not a secret. */
function digest(v: unknown): string {
  const s = canon(v);
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}
const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const boxOf = (m: Y.Map<unknown>): RemovalBox => ({
  left: num(m.get("left"), 0), top: num(m.get("top"), 0), width: num(m.get("width"), 0), height: num(m.get("height"), 0),
  scaleX: num(m.get("scaleX"), 1), scaleY: num(m.get("scaleY"), 1),
});
const memberBoxOf = (m: Y.Map<unknown>): RemovalMemberBox => ({ ...boxOf(m), angle: num(m.get("angle"), 0) });
const sameBox = (a: Record<string, number>, b: Record<string, number>, keys: readonly string[]) => keys.every((k) => a[k] === b[k]);
/** What a node shows, apart from its map: replaceItemNode keeps the map and changes these. */
const IDENTITY_KEYS = ["type", "itemId", "itemKind", "part", "detachedFrom", "subdocGuid", "artifactId"] as const;
const keyOf = (m: Y.Map<unknown>): string => digest(Object.fromEntries(IDENTITY_KEYS.map((k) => [k, m.get(k) ?? null])));
/**
 * The same node as recorded: it shows the same thing (`key`), and it is the same Yjs map or one whose
 * data is identical (put back by another undo).
 */
const sameNode = (m: Y.Map<unknown>, ref: string | null, sum: string | null, key: string | null) =>
  key !== null && keyOf(m) === key && ((ref !== null && refOf(m) === ref) || (sum !== null && digest(m.toJSON()) === sum));

const groupsOf = (nodes: readonly NodeSnapshot[], unparented: readonly RemovalUnparented[]): RemovalGroup[] =>
  nodes.filter((s) => s.map === "sections").map((s) => ({ id: s.id, members: unparented.filter((u) => u.sectionId === s.id).map((u) => u.id).sort() }));
const SEALED = ["kind", "version", "removed", "cascaded", "nodes", "unparented", "containers", "groups"] as const;
/** The record's own digest: every field but `sum`, as canonical JSON, so a JSON round trip keeps it. */
const sealOf = (v: Json): string => digest(Object.fromEntries(SEALED.map((k) => [k, v[k]])));
/**
 * Starts recording a removal. Call it inside the removal's transaction before anything is deleted,
 * then call `finish` in the same transaction after the removal: the inverse holds only what was
 * actually deleted, the members that were actually let go, every live parent and ancestor of a
 * deleted node, and the group boxes from before the removal.
 */
export function beginNodeRemoval(doc: Y.Doc, removed: readonly string[], cascaded: readonly string[]): { finish(): NodeRemovalInverse } {
  const before = getNodeSnapshots(doc, [...removed, ...cascaded]), taken = new Set(before.map((s) => s.id));
  const refs = new Map(before.map((s) => [s.id, refOf(live(doc, s.map, s.id)!)]));
  const members = new Map<string, string>();
  for (const s of before) if (s.map === "sections") for (const [id, m] of arts(doc)) if (m instanceof Y.Map && m.get("parentId") === s.id) members.set(id, s.id);
  const groupsBefore = new Map<string, RemovalBox>(), extentsBefore = new Map<string, RemovalExtent | null>(), indexBefore = parentIndex(doc);
  for (const s of before) {
    const g = s.map === "artboards" ? groupAbove(doc, s.id) : null;
    const m = g && !taken.has(g) ? live(doc, "sections", g) : undefined;
    if (g && m && !groupsBefore.has(g)) { groupsBefore.set(g, boxOf(m)); extentsBefore.set(g, groupExtent(doc, g, indexBefore)); }
  }
  return {
    finish(): NodeRemovalInverse {
      const nodes: RemovedNode[] = before.filter((s) => !liveAny(doc, s.id)).map((s) => ({ ...s, ref: refs.get(s.id)! })), gone = new Set(nodes.map((s) => s.id));
      const sections = new Set(nodes.filter((s) => s.map === "sections").map((s) => s.id));
      const unparented: RemovalUnparented[] = [], index = parentIndex(doc);
      for (const [id, sectionId] of members) {
        const m = live(doc, "artboards", id);
        if (!m || !sections.has(sectionId) || (m.get("parentId") ?? null) !== null) continue;
        unparented.push({ id, sectionId, locked: m.get("locked") === true, ref: refOf(m), sum: digest(m.toJSON()), key: keyOf(m), box: memberBoxOf(m), reach: reachOf(doc, id, index) });
      }
      const containers = new Map<string, RemovalContainer>();
      /** Records a live parent or ancestor (or a dangling parent) and returns the next id up. */
      const record = (id: string): unknown => {
        const map = mapOf(doc, id), m = map ? live(doc, map, id) : undefined;
        if (!map || !m) { containers.set(id, { id, map: null, parentId: null, locked: false, ref: null, sum: null, key: null, box: null, before: null, reach: null, reachBefore: null }); return null; }
        const pid = m.get("parentId"), parentId = typeof pid === "string" ? pid : null;
        containers.set(id, {
          id, map, parentId, locked: m.get("locked") === true, ref: refOf(m), sum: digest(m.toJSON()), key: keyOf(m), box: memberBoxOf(m),
          before: map === "sections" ? (groupsBefore.get(id) ?? boxOf(m)) : null,
          reach: map === "sections" ? groupExtent(doc, id, index) : null,
          reachBefore: map === "sections" ? (extentsBefore.has(id) ? extentsBefore.get(id)! : groupExtent(doc, id, index)) : null,
        });
        return parentId;
      };
      for (const s of nodes) {
        let pid: unknown = s.data.parentId;
        while (typeof pid === "string" && !gone.has(pid) && !containers.has(pid)) pid = record(pid);
      }
      const inverse = {
        kind: NODE_REMOVAL_INVERSE_KIND, version: NODE_REMOVAL_INVERSE_VERSION,
        removed: [...new Set(removed)].filter((id) => gone.has(id)),
        cascaded: [...new Set(cascaded)].filter((id) => gone.has(id) && !removed.includes(id)),
        nodes, unparented, containers: [...containers.values()], groups: groupsOf(nodes, unparented),
      };
      return { ...inverse, sum: sealOf(JSON.parse(JSON.stringify(inverse)) as Json) };
    },
  };
}

/** Any id the canvas takes for a node or a group (the schemas ask only for a non-empty string), so every removal can be recorded. */
const goodId = (v: unknown): v is string => CanvasItemNodeSchema.shape.id.safeParse(v).success || CanvasSectionSchema.shape.id.safeParse(v).success;
const REF = /^\d{1,16}:\d{1,16}$/, SUM = /^[0-9a-f]{14}$/;
const isRef = (v: unknown): v is string => typeof v === "string" && REF.test(v);
const isSum = (v: unknown): v is string => typeof v === "string" && SUM.test(v);
const CONTAINER_KEYS = ["parentId", "ref", "sum", "key", "box", "before", "reach", "reachBefore"] as const;
function jsonProblem(v: unknown, path: string): string | null {
  if (v === null || typeof v === "string" || typeof v === "boolean") return null;
  if (typeof v === "number") return Number.isFinite(v) ? null : `${path} is not a finite number`;
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) { const p = jsonProblem(v[i], `${path}[${i}]`); if (p) return p; } return null; }
  if (isObj(v)) {
    if (Object.hasOwn(v, "__proto__")) return `${path} has a __proto__ key`;
    for (const [k, x] of Object.entries(v)) { const p = jsonProblem(x, `${path}.${k}`); if (p) return p; }
    return null;
  }
  return `${path} is not JSON`;
}
const boxProblem = (v: unknown, keys: readonly string[], what: string): string | null =>
  isObj(v) && keys.every((k) => typeof v[k] === "number" && Number.isFinite(v[k])) ? null : `${what} is not a box of finite numbers`;
/** Why a stored value is not a complete, usable removal inverse, or null when it is. */
export function nodeRemovalInverseProblem(value: unknown): string | null {
  if (!isObj(value)) return "the inverse is not an object";
  if (value.kind !== NODE_REMOVAL_INVERSE_KIND) return `the inverse kind is not ${NODE_REMOVAL_INVERSE_KIND}`;
  if (value.version !== NODE_REMOVAL_INVERSE_VERSION) return `the inverse version ${JSON.stringify(value.version)} is not supported`;
  for (const k of ["removed", "cascaded", "nodes", "unparented", "containers", "groups"] as const) if (!Array.isArray(value[k])) return `${k} is not a list`;
  if (!isSum(value.sum)) return "the inverse has no digest of its entries";
  const removed = value.removed as unknown[], cascaded = value.cascaded as unknown[];
  if (!removed.every(goodId) || !cascaded.every(goodId)) return "removed and cascaded must hold node ids";
  const listed = new Set<string>([...removed, ...cascaded] as string[]);
  if (listed.size !== removed.length + cascaded.length) return "removed and cascaded repeat an id";
  const nodes = new Map<string, MapName>(), parents = new Set<string>();
  for (const s of value.nodes as unknown[]) {
    if (!isObj(s) || !goodId(s.id) || (s.map !== "artboards" && s.map !== "sections") || !isObj(s.data)) return "a node entry is not {id, map, data, ref}";
    if (!isRef(s.ref)) return `node ${s.id}: ref is missing`;
    if (s.data.id !== s.id) return `node ${s.id}: data.id does not match`;
    if (nodes.has(s.id)) return `node ${s.id} is listed twice`;
    const p = jsonProblem(s.data, `node ${s.id}`);
    if (p) return p;
    nodes.set(s.id, s.map);
    const pid = s.data.parentId;
    if (pid !== undefined && pid !== null && !goodId(pid)) return `node ${s.id}: parentId is not a node id`;
    if (typeof pid === "string") parents.add(pid);
  }
  if (nodes.size !== listed.size || [...listed].some((id) => !nodes.has(id))) return "nodes must hold exactly the removed and cascaded ids";
  const members = new Set<string>();
  for (const u of value.unparented as unknown[]) {
    if (!isObj(u) || !goodId(u.id) || !goodId(u.sectionId) || typeof u.locked !== "boolean") return "an unparented entry is not {id, sectionId, locked, ref, sum, key, box, reach}";
    if (!isRef(u.ref) || !isSum(u.sum) || !isSum(u.key)) return `member ${u.id}: ref, sum or key is missing`;
    const b = boxProblem(u.box, MEMBER_BOX_KEYS, `member ${u.id}: box`) ?? boxProblem(u.reach, EXTENT_KEYS, `member ${u.id}: reach`);
    if (b) return b;
    if (nodes.get(u.sectionId) !== "sections") return `member ${u.id}: its group ${u.sectionId} is not a removed group`;
    if (nodes.has(u.id) || members.has(u.id)) return `member ${u.id} is listed twice`;
    members.add(u.id);
  }
  const listedGroups = new Set<string>();
  for (const g of value.groups as unknown[]) {
    if (!isObj(g) || !goodId(g.id) || !Array.isArray(g.members) || !g.members.every(goodId)) return "a group entry is not {id, members}";
    if (nodes.get(g.id) !== "sections") return `group ${g.id} is not a removed group`;
    if (listedGroups.has(g.id)) return `group ${g.id} is listed twice`;
    listedGroups.add(g.id);
    const named = new Set(g.members as string[]), entries = (value.unparented as Json[]).filter((u) => u.sectionId === g.id);
    if (named.size !== g.members.length) return `group ${g.id} names a member twice`;
    for (const id of named) if (!entries.some((u) => u.id === id)) return `member ${id} of group ${g.id} has no unparented entry`;
    for (const u of entries) if (!named.has(u.id)) return `member ${u.id} is not in the member list of group ${g.id}`;
  }
  for (const [id, map] of nodes) if (map === "sections" && !listedGroups.has(id)) return `removed group ${id} has no member list`;
  const containers = new Map<string, string | null>();
  for (const c of value.containers as unknown[]) {
    if (!isObj(c) || !goodId(c.id) || (c.map !== "artboards" && c.map !== "sections" && c.map !== null) || typeof c.locked !== "boolean" || !CONTAINER_KEYS.every((k) => k in c))
      return "a container entry is not {id, map, parentId, locked, ref, sum, key, box, before, reach, reachBefore}";
    if (nodes.has(c.id) || containers.has(c.id)) return `container ${c.id} is listed twice`;
    if (c.map === null) {
      if (CONTAINER_KEYS.some((k) => c[k] !== null) || c.locked !== false) return `container ${c.id}: a parent that was gone has no parentId, ref, sum, key, lock, box, before, reach or reachBefore`;
    } else {
      if (c.parentId !== null && !goodId(c.parentId)) return `container ${c.id}: parentId is not a node id`;
      if (!isRef(c.ref) || !isSum(c.sum) || !isSum(c.key)) return `container ${c.id}: ref, sum or key is missing`;
      const b = boxProblem(c.box, MEMBER_BOX_KEYS, `container ${c.id}: box`);
      if (b) return b;
      if (c.map === "artboards" && (c.before !== null || c.reach !== null || c.reachBefore !== null)) return `container ${c.id}: only a group keeps a box from before the removal and its members' reach`;
      if (c.map === "sections") {
        const p = boxProblem(c.before, BOX_KEYS, `container ${c.id}: before`) ?? (c.reach === null ? null : boxProblem(c.reach, EXTENT_KEYS, `container ${c.id}: reach`))
          ?? (c.reachBefore === null ? null : boxProblem(c.reachBefore, EXTENT_KEYS, `container ${c.id}: reachBefore`));
        if (p) return p;
        if (c.locked && !sameBox(c.before, c.box, BOX_KEYS)) return `container ${c.id}: a locked group is never refit`;
        if (c.reach === null && !sameBox(c.before, c.box, BOX_KEYS)) return `container ${c.id}: a group the removal refit has no reach for its members`;
        if (c.reachBefore === null && !sameBox(c.before, c.box, BOX_KEYS)) return `container ${c.id}: a group the removal refit has no reach from before the removal`;
      }
    }
    containers.set(c.id, c.parentId as string | null);
  }
  for (const pid of parents) if (!nodes.has(pid) && !containers.has(pid)) return `parent ${pid} of a removed node has no container record`;
  for (const [id, pid] of containers) if (pid !== null && !containers.has(pid) && !nodes.has(pid)) return `container ${id}: its parent ${pid} has no container record`;
  const related = new Set<string>();
  for (let p of parents as Set<string | null>) while (p !== null && containers.has(p) && !related.has(p)) { related.add(p); p = containers.get(p)!; }
  for (const id of containers.keys()) if (!related.has(id)) return `container ${id} is not a parent or an ancestor of a removed node`;
  if (sealOf(value) !== value.sum) return "the inverse does not match its digest: an entry was lost or changed after the removal recorded it";
  return null;
}
export function parseNodeRemovalInverse(value: unknown): NodeRemovalInverse {
  const problem = nodeRemovalInverseProblem(value);
  if (problem) throw new Error(`parseNodeRemovalInverse: ${problem}`);
  return JSON.parse(JSON.stringify(value)) as NodeRemovalInverse;
}

const sameAsSnapshot = (m: Y.Map<unknown>, s: NodeSnapshot): boolean => canon(m.toJSON()) === canon(s.data);
/** The member as this record's restore leaves it: the same node (its map, or its data with the membership the restore wrote undone). */
const restoredMember = (m: Y.Map<unknown>, u: RemovalUnparented): boolean =>
  keyOf(m) === u.key && (refOf(m) === u.ref || digest({ ...m.toJSON(), parentId: null }) === u.sum);
/**
 * The parent as this record's restore leaves it: the same node (its map, or its data with what the restore wrote
 * on it undone: the box a refit restored, or the membership of a parent that is also a member the record let go).
 */
const restoredContainer = (m: Y.Map<unknown>, c: RemovalContainer, member: boolean): boolean => {
  if (sameNode(m, c.ref, c.sum, c.key)) return true;
  if (c.key === null || keyOf(m) !== c.key) return false;
  if (member && digest({ ...m.toJSON(), parentId: null }) === c.sum) return true;
  if (c.map !== "sections" || !c.box) return false;
  return digest({ ...m.toJSON(), ...Object.fromEntries(BOX_KEYS.map((k) => [k, c.box![k]])) }) === c.sum;
};
const OTHER_MAP = { artboards: "sections", sections: "artboards" } as const;
const sectionsFirst = (s: NodeSnapshot): number => (s.map === "sections" ? 0 : !isNativeNodeType(s.data.type) && s.data.part == null ? 1 : 2);
type Plan = { conflicts: NodeRestoreConflict[]; already: boolean; nodes: NodeSnapshot[]; reparent: RemovalUnparented[]; refit: RemovalContainer[] };
const refuse = (conflicts: NodeRestoreConflict[]): Plan => ({ conflicts, already: false, nodes: [], reparent: [], refit: [] });
const ALREADY: Plan = { conflicts: [], already: true, nodes: [], reparent: [], refit: [] };
const sameReach = (a: RemovalExtent | null, b: RemovalExtent | null) => (a === null || b === null ? a === b : sameBox(a as never, b as never, EXTENT_KEYS));
function containerConflicts(doc: Y.Doc, inv: NodeRemovalInverse, users: Map<string, string[]>, index: Map<string, string[]>): { conflicts: NodeRestoreConflict[]; refit: RemovalContainer[] } {
  const conflicts: NodeRestoreConflict[] = [], refit: RemovalContainer[] = [];
  for (const c of inv.containers) {
    const who = users.get(c.id) ?? [c.id], say = (code: NodeRestoreConflictCode, detail: string) => { for (const id of who) conflicts.push({ code, id, detail }); };
    if (c.map === null) {
      if (liveAny(doc, c.id)) say("parent-replaced", `${c.id} was gone when ${who.join(", ")} was removed, and something lives at that id now`);
      continue;
    }
    const m = live(doc, c.map, c.id);
    if (!m) { say("parent-missing", `${who.join(", ")} sat in ${c.id}, which is gone`); continue; }
    if (live(doc, OTHER_MAP[c.map], c.id)) { say("parent-replaced", `something else now lives at ${c.id} as well, so which node ${who.join(", ")} sat in is unclear`); continue; }
    if (!sameNode(m, c.ref, c.sum, c.key)) { say("parent-replaced", `${c.id} is a different node from the one ${who.join(", ")} sat in`); continue; }
    if (m.get("locked") === true && !c.locked) { say("parent-locked", `${c.id} was locked after the removal`); continue; }
    const moved = (m.get("parentId") ?? null) !== c.parentId, reshaped = !sameBox(memberBoxOf(m) as never, c.box as never, MEMBER_BOX_KEYS);
    if (c.map === "sections" && (moved || reshaped)) { conflicts.push({ code: "group-changed", id: c.id, detail: `group ${c.id} was resized or moved after the removal` }); continue; }
    if (moved || reshaped) { say("parent-changed", `${c.id} was ${moved ? "put in another parent" : "moved or resized"} after the removal`); continue; }
    if (c.map !== "sections" || sameBox(c.before as never, c.box as never, BOX_KEYS)) continue;
    // The box goes back as it was before the removal, so the members the group kept must take exactly the
    // space they took then: a member a peer added, moved or took out (merged under this removal's own refit,
    // which can win the box) would otherwise sit in a box never fitted to it.
    if (!sameReach(groupExtent(doc, c.id, index), c.reach)) { conflicts.push({ code: "group-changed", id: c.id, detail: `the members of group ${c.id} take other space than after the removal, so its old box would not fit them` }); continue; }
    refit.push(c);
  }
  return { conflicts, refit };
}
function planRestore(doc: Y.Doc, inv: NodeRemovalInverse): Plan {
  const bad = nodeRemovalInverseProblem(inv);
  if (bad) return refuse([{ code: "invalid", id: "", detail: bad }]);
  const conflicts: NodeRestoreConflict[] = [];
  for (const s of inv.nodes) {
    const p = entityProblem(s.map, s.id, s.data);
    if (p) conflicts.push({ code: "invalid", id: s.id, detail: p });
  }
  if (conflicts.length) return refuse(conflicts);
  if (!inv.nodes.length) return ALREADY;
  const restoring = new Set(inv.nodes.map((s) => s.id)), users = new Map<string, string[]>();
  const up = new Map(inv.containers.map((c) => [c.id, c.parentId]));
  for (const s of inv.nodes) {
    const seen = new Set<string>();
    for (let pid: unknown = s.data.parentId; typeof pid === "string" && !restoring.has(pid) && !seen.has(pid); pid = up.get(pid)) {
      seen.add(pid); users.set(pid, [...(users.get(pid) ?? []), s.id]);
    }
  }
  const present = inv.nodes.filter((s) => liveAny(doc, s.id));
  if (present.length === inv.nodes.length) {
    // Already restored only when the canvas is what this restore would have made: the same nodes, the same
    // members back in their groups and the same parents. The identity checks are the ones a first restore
    // makes, so a member or parent replaced in place, or a group put back some other way around another
    // node, is not mistaken for this record's restore.
    for (const s of present) {
      const m = live(doc, s.map, s.id);
      if (!m || !sameAsSnapshot(m, s)) conflicts.push({ code: "node-exists", id: s.id, detail: `node ${s.id} is on the canvas and was changed after it came back` });
      // A node of the other kind at the same id (an item and a group made there by two peers) is not this restore.
      else if (live(doc, OTHER_MAP[s.map], s.id)) conflicts.push({ code: "node-exists", id: s.id, detail: `something else lives at ${s.id} as well, so this restore is not what is there` });
    }
    for (const u of inv.unparented) {
      const m = live(doc, "artboards", u.id);
      if (!m) conflicts.push({ code: "member-missing", id: u.id, detail: `member ${u.id} of group ${u.sectionId} was deleted` });
      else if (!restoredMember(m, u)) conflicts.push({ code: "member-replaced", id: u.id, detail: `${u.id} is a different node from the member group ${u.sectionId} let go of` });
      else if (m.get("parentId") !== u.sectionId) conflicts.push({ code: "member-moved", id: u.id, detail: `member ${u.id} is no longer in group ${u.sectionId}` });
    }
    const members = new Set(inv.unparented.map((u) => u.id)), index = parentIndex(doc);
    // The restore put each group back with its old box around members it left where they were: a member a peer moved
    // while the restore ran (or since) leaves that box on members it may no longer fit, which is not this restore.
    // `reach` is the space a member took right after the removal, so the layers and parts this record put back (each
    // checked above to be as it was) are left out of the space it takes now.
    const misfit = new Set<string>(), without = new Map([...index].map(([p, kids]) => [p, kids.filter((k) => !restoring.has(k))]));
    for (const u of inv.unparented)
      if (!misfit.has(u.sectionId) && live(doc, "artboards", u.id) && !sameBox(reachOf(doc, u.id, without) as never, u.reach as never, EXTENT_KEYS)) misfit.add(u.sectionId);
    for (const id of misfit)
      conflicts.push({ code: "group-changed", id, detail: `the members of group ${id} take other space than this restore left them in, so its box no longer fits them` });
    for (const c of inv.containers) {
      const who = users.get(c.id) ?? [c.id], say = (code: NodeRestoreConflictCode, detail: string) => { for (const id of who) conflicts.push({ code, id, detail }); };
      if (c.map === null) {
        if (liveAny(doc, c.id)) say("parent-replaced", `${c.id} was gone when ${who.join(", ")} was removed, and something lives at that id now`);
        continue;
      }
      const m = live(doc, c.map, c.id);
      if (!m) { say("parent-missing", `${who.join(", ")} sat in ${c.id}, which is gone`); continue; }
      if (live(doc, OTHER_MAP[c.map], c.id)) { say("parent-replaced", `something else now lives at ${c.id} as well, so which node ${who.join(", ")} sat in is unclear`); continue; }
      if (!restoredContainer(m, c, members.has(c.id))) { say("parent-replaced", `${c.id} is a different node from the one ${who.join(", ")} sat in`); continue; }
      if (c.map !== "sections" || sameBox(c.before as never, c.box as never, BOX_KEYS)) continue;
      if (!sameBox(boxOf(m) as never, c.before as never, BOX_KEYS)) conflicts.push({ code: "group-changed", id: c.id, detail: `group ${c.id} changed after it was restored` });
      // The restore wrote the group's old box back for the members it had before the removal: a peer that moved,
      // added or took out a member while that restore ran leaves the old box on members it no longer fits.
      else if (!sameReach(groupExtent(doc, c.id, index), c.reachBefore))
        conflicts.push({ code: "group-changed", id: c.id, detail: `the members of group ${c.id} take other space than this restore left them in, so its box no longer fits them` });
    }
    return conflicts.length ? refuse(conflicts) : ALREADY;
  }
  for (const s of present) conflicts.push({ code: "node-exists", id: s.id, detail: `node ${s.id} is on the canvas again` });
  // The removal left its own deleted map as the last thing at each id. Anything later there means the node came back
  // (this record's restore, another undo, a peer) and was removed again: putting it back would undo that removal.
  for (const s of inv.nodes) {
    if (present.includes(s)) continue;
    const last = doc.getMap(s.map)._map.get(s.id);
    if (!last) conflicts.push({ code: "node-removed-again", id: s.id, detail: `node ${s.id} was never removed from this canvas` });
    else if (lastRefOf(last) !== s.ref) conflicts.push({ code: "node-removed-again", id: s.id, detail: `node ${s.id} came back after this removal and was removed again` });
  }
  const held = containerConflicts(doc, inv, users, parentIndex(doc));
  conflicts.push(...held.conflicts);
  const layersFor = new Map<string, number>();
  for (const s of inv.nodes) if (isNativeNodeType(s.data.type) && typeof s.data.parentId === "string" && !restoring.has(s.data.parentId)) layersFor.set(s.data.parentId, (layersFor.get(s.data.parentId) ?? 0) + 1);
  if (layersFor.size) {
    const count = new Map<string, number>();
    for (const [, m] of arts(doc)) if (m instanceof Y.Map && isNativeNodeType(m.get("type"))) { const p = m.get("parentId") as string; count.set(p, (count.get(p) ?? 0) + 1); }
    for (const [fid, n] of layersFor) if ((count.get(fid) ?? 0) + n > FRAME_CHILDREN_MAX) conflicts.push({ code: "frame-full", id: fid, detail: `frame ${fid} would hold more than ${FRAME_CHILDREN_MAX} layers` });
  }
  const reparent: RemovalUnparented[] = [], index = parentIndex(doc);
  for (const u of inv.unparented) {
    const m = live(doc, "artboards", u.id);
    if (!m) { conflicts.push({ code: "member-missing", id: u.id, detail: `member ${u.id} of group ${u.sectionId} was deleted` }); continue; }
    if (!sameNode(m, u.ref, u.sum, u.key)) { conflicts.push({ code: "member-replaced", id: u.id, detail: `${u.id} is a different node from the member group ${u.sectionId} let go of` }); continue; }
    const pid = m.get("parentId") ?? null;
    if (pid !== null) { conflicts.push({ code: "member-moved", id: u.id, detail: `member ${u.id} moved to ${String(pid)} after the removal` }); continue; }
    if (m.get("locked") === true && !u.locked) { conflicts.push({ code: "member-locked", id: u.id, detail: `member ${u.id} was locked after the removal` }); continue; }
    if (!sameBox(memberBoxOf(m) as never, u.box as never, MEMBER_BOX_KEYS)) { conflicts.push({ code: "member-changed", id: u.id, detail: `member ${u.id} was moved or resized after the removal` }); continue; }
    if (!sameBox(reachOf(doc, u.id, index) as never, u.reach as never, EXTENT_KEYS)) { conflicts.push({ code: "member-changed", id: u.id, detail: `the layers or parts of member ${u.id} reach elsewhere since the removal, so group ${u.sectionId}'s box would no longer fit` }); continue; }
    reparent.push(u);
  }
  // A live node that points at a node this restore puts back, which the removal did not record there:
  // a peer put it in the group (or frame, or item) while the removal ran. Restoring would pull it in
  // silently, into a box that was never fitted to it, so it is refused until the node is moved out.
  const accounted = new Set(inv.groups.flatMap((g) => g.members));
  for (const map of ["artboards", "sections"] as const) {
    for (const [id, m] of doc.getMap(map)) {
      if (!(m instanceof Y.Map) || restoring.has(id) || accounted.has(id)) continue;
      const pid = m.get("parentId");
      if (typeof pid === "string" && restoring.has(pid)) conflicts.push({ code: "member-joined", id, detail: `${id} was put in ${pid} after the removal, which did not record it there` });
    }
  }
  if (conflicts.length) return refuse(conflicts);
  return { conflicts: [], already: false, nodes: [...inv.nodes].sort((a, b) => sectionsFirst(a) - sectionsFirst(b)), reparent, refit: held.refit };
}
/**
 * Writes only what the removal changed: the removed nodes, each member's membership pair and the box keys a refit changed;
 * and, with the canvas meta, the state the restore was made on (RESTORE_BASIS_KEY), so the sync server knows what its
 * writer held when it wrote these boxes.
 */
function write(doc: Y.Doc, plan: Plan): void {
  const basis = restoreBasis(doc);
  for (const s of plan.nodes) put(doc, s.map, JSON.parse(JSON.stringify(s.data)) as Json & { id: string });
  // The membership pair, as applyMembership writes it, so a concurrent move into a frame resolves to one
  // peer's whole membership; orderIndex is left alone so a concurrent reorder survives.
  for (const u of plan.reparent) writeMembership(doc, u.id, u.sectionId);
  for (const c of plan.refit) {
    const m = secs(doc).get(c.id)!;
    for (const k of BOX_KEYS) if (m.get(k) !== c.before![k]) m.set(k, c.before![k]);
  }
  touch(doc);
  root(doc, "meta").set(RESTORE_BASIS_KEY, basis);
}
/**
 * The node a gate refusal names (`${map}/${id}: why`). An id can hold ":" and even ": ", so the longest id of this
 * record that the refusal starts with wins; another id falls back to the text up to the first ": ".
 */
function rejectedId(problem: string, inv: NodeRemovalInverse): string {
  let best: string | null = null;
  for (const id of [...inv.nodes.map((s) => s.id), ...inv.unparented.map((u) => u.id), ...inv.containers.map((c) => c.id)])
    if ((problem.startsWith(`artboards/${id}: `) || problem.startsWith(`sections/${id}: `)) && (best === null || id.length > best.length)) best = id;
  return best ?? /^(?:artboards|sections)\/(.+?): /.exec(problem)?.[1] ?? "";
}
function gated(doc: Y.Doc, inv: NodeRemovalInverse, opts: RestoreRemovedNodesOptions): Plan {
  const plan = planRestore(doc, inv);
  if (plan.conflicts.length || plan.already) return plan;
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
    scratch.transact(() => write(scratch, plan));
    const problem = updateProblem(doc, Y.encodeStateAsUpdate(scratch, Y.encodeStateVector(doc)), opts.gate ?? {});
    if (problem) return refuse([{ code: "rejected", id: rejectedId(problem, inv), detail: problem }]);
    return plan;
  } finally { scratch.destroy(); }
}
/** Read only: what restoring would do, or why it is refused. */
export function previewRestoreRemovedNodes(doc: Y.Doc, inverse: NodeRemovalInverse, opts: RestoreRemovedNodesOptions = {}): RestoreRemovedNodesPreview {
  const plan = gated(doc, inverse, opts);
  if (plan.conflicts.length) return { status: "refused", conflicts: plan.conflicts };
  if (plan.already) return { status: "already-restored" };
  return { status: "ready", restore: plan.nodes.map((s) => s.id), reparent: plan.reparent.map((u) => u.id) };
}
/** Puts back exactly what one removal took, in one transaction. A refusal writes nothing; a repeat writes nothing. */
export function restoreRemovedNodes(doc: Y.Doc, inverse: NodeRemovalInverse, origin: OpOrigin, opts: RestoreRemovedNodesOptions = {}): RestoreRemovedNodesResult {
  assertOrigin(origin);
  const plan = gated(doc, inverse, opts);
  if (plan.conflicts.length) return { status: "refused", conflicts: plan.conflicts };
  if (plan.already) return { status: "already-restored", restored: [], reparented: [] };
  tx(doc, origin, () => write(doc, plan));
  return { status: "restored", restored: plan.nodes.map((s) => s.id), reparented: plan.reparent.map((u) => u.id) };
}
