import * as Y from "yjs";
import { isNativeNodeType, type CanvasItemNode, type GenErrorCode, type GenJobStatus } from "@stash/schema";
import {
  createSection, docInternals, findFreeCentre, frameChildIds, getNodeSnapshots, groupName, hasNode, listItemNodes,
  lockedPartOf, obstacles, PLACE_ONCE_ID, placeItem, placedSize, PLACEMENT_GAP, remove, removalCascade, setLocked,
  type NodeSnapshot, type OpOrigin, type PlaceItemInput,
} from "./ops.ts";
import { beginNodeRemoval, type NodeRemovalInverse } from "./removal-inverse.ts";
import { arts, deletedGroup, fitBox, groupExtent, parentIndex, refitAutoInPlace, secs } from "./group-bounds.ts";
import { BEHAVIOUR } from "./schema.ts";
import { frameScopeGrant } from "./scope.ts";
import { groupNodes, setGroup, setGroupProblem } from "./group-ops.ts";

const { tx, patch, get, values, touch, writeMembership } = docInternals;
type Json = Record<string, any>;
export function anchor(doc: Y.Doc): { x: number; y: number } {
  const obs = obstacles(doc);
  return obs.length
    ? { x: (Math.min(...obs.map((b) => b.left)) + Math.max(...obs.map((b) => b.left + b.width))) / 2, y: (Math.min(...obs.map((b) => b.top)) + Math.max(...obs.map((b) => b.top + b.height))) / 2 }
    : { x: 0, y: 0 };
}
export const freeSpot = (doc: Y.Doc, x: number | undefined, y: number | undefined, width: number, height: number, exclude?: string[]) =>
  x !== undefined && y !== undefined ? { x, y } : findFreeCentre(doc, { near: { x: x ?? anchor(doc).x, y: y ?? anchor(doc).y }, width, height, gap: PLACEMENT_GAP, exclude });
export function agentPlaceItem(doc: Y.Doc, input: Omit<PlaceItemInput, "x" | "y"> & { x?: number; y?: number }, origin: OpOrigin): string {
  return tx(doc, origin, () => {
    const { width, height } = placedSize(input), at = freeSpot(doc, input.x, input.y, width, height);
    const id = placeItem(doc, { ...input, x: at.x, y: at.y }, origin);
    patch(doc, "artboards", id, { createdBy: origin });
    return id;
  });
}
/** agentPlaceItem under a caller-chosen id: a retry with the same id changes nothing. */
export function agentPlaceItemOnce(doc: Y.Doc, id: string, input: Omit<PlaceItemInput, "x" | "y"> & { x?: number; y?: number }, origin: OpOrigin): { id: string; written: boolean } {
  if (typeof id !== "string" || !PLACE_ONCE_ID.test(id)) throw new Error(`agentPlaceItemOnce: bad node id ${JSON.stringify(id)}`);
  return tx(doc, origin, () => {
    if (hasNode(doc, id)) return { id, written: false };
    const { width, height } = placedSize(input), at = freeSpot(doc, input.x, input.y, width, height);
    docInternals.placeItemAs(doc, id, { ...input, x: at.x, y: at.y }, origin);
    patch(doc, "artboards", id, { createdBy: origin });
    return { id, written: true };
  });
}
/**
 * True when a node at this id was deleted and nothing lives there now: a caller that places under
 * chosen ids (agentPlaceItemOnce) checks it to tell a slot the person deleted from one never filled.
 */
export function deletedNode(doc: Y.Doc, id: unknown): boolean {
  if (typeof id !== "string" || arts(doc).has(id)) return false;
  return (arts(doc) as unknown as { _map: Map<string, { deleted: boolean }> })._map.get(id)?.deleted === true;
}
export function agentCreateSection(doc: Y.Doc, input: { name: string; nodeIds?: string[]; x?: number; y?: number }, origin: OpOrigin): string {
  const ids = [...new Set(input.nodeIds ?? [])], name = groupName(input.name);
  if (ids.length) {
    const problem = setGroupProblem(doc, ids, null);
    if (problem) throw new Error(problem);
    if (input.x === undefined || input.y === undefined) return groupNodes(doc, ids, name, origin);
  }
  return tx(doc, origin, () => {
    const { width, height } = BEHAVIOUR.sectionSize, at = freeSpot(doc, input.x, input.y, width, height);
    const id = createSection(doc, { left: at.x, top: at.y, width, height, name }, origin);
    patch(doc, "sections", id, { createdBy: origin });
    if (ids.length) setGroup(doc, ids, id, origin);
    return id;
  });
}
/** Why agentEnsureSectionOnce would refuse this id for this origin before looking at members, or null. */
export function sectionOnceProblem(doc: Y.Doc, id: string, origin: OpOrigin): string | null {
  if (typeof id !== "string" || !PLACE_ONCE_ID.test(id)) return `bad group id ${JSON.stringify(id)}`;
  if (docInternals.get<Json>(doc, "artboards", id)) return `${id} is taken by a node that is not a group`;
  const s = get<Json>(doc, "sections", id);
  if (!s) return deletedGroup(doc, id) ? `group ${id} was deleted` : null;
  if (s.createdBy !== origin) return `group ${id} was made by someone else`;
  return s.locked === true ? `group ${id} is locked` : null;
}
export interface EnsureSectionOnceInput { name: string; nodeIds: readonly string[] }
export interface EnsureSectionOnceResult { id: string; status: "created" | "joined"; added: string[] }
const EDGE = 1e-6;
/** Whether an auto-fit group's box already holds the box a refit would give it. */
function holdsMembers(doc: Y.Doc, sectionId: string): boolean {
  const s = secs(doc).get(sectionId), e = groupExtent(doc, sectionId, parentIndex(doc));
  if (!(s instanceof Y.Map) || !e) return true;
  const n = (k: string, d: number) => (typeof s.get(k) === "number" && Number.isFinite(s.get(k)) ? (s.get(k) as number) : d);
  const f = fitBox(e), w = n("width", 0) * n("scaleX", 1), h = n("height", 0) * n("scaleY", 1), x = n("left", 0), y = n("top", 0);
  return x - w / 2 <= f.left - f.width / 2 + EDGE && x + w / 2 >= f.left + f.width / 2 - EDGE
    && y - h / 2 <= f.top - f.height / 2 + EDGE && y + h / 2 >= f.top + f.height / 2 - EDGE;
}
/**
 * Moves ids into the group, writing only the membership pair (type and parentId; a concurrent
 * applyMembership writes the same pair, so one peer's membership wins whole) and never orderIndex,
 * so a peer's concurrent reorder of a member survives. Returns the ids moved and the groups they left.
 */
function joinSection(doc: Y.Doc, ids: readonly string[], sectionId: string): { moved: string[]; left: string[] } {
  const moved: string[] = [], left = new Set<string>();
  for (const id of ids) {
    const cur = arts(doc).get(id)!.get("parentId") ?? null;
    if (cur === sectionId) continue;
    writeMembership(doc, id, sectionId);
    moved.push(id);
    if (typeof cur === "string") left.add(cur);
  }
  return { moved, left: [...left] };
}
/**
 * A group under a caller-chosen id, for retries and peers that must agree on one group. With nothing at
 * the id it makes an auto-fit group of nodeIds stamped createdBy = origin; with this origin's unlocked group
 * there it moves nodeIds in (a rename by the person does not matter). Anything else at the id, a deleted
 * group included, is refused before any write. Members keep their order keys. An auto-fit group is refit
 * when members join, and on any call (nodeIds may be empty) when its box no longer holds its members,
 * as after two peers made the group at once: a retry repairs it, and a repeat with nothing to do writes
 * nothing. A group with auto-fit off keeps its box. One transaction; safe inside a caller's transaction.
 */
export function agentEnsureSectionOnce(doc: Y.Doc, id: string, input: EnsureSectionOnceInput, origin: OpOrigin): EnsureSectionOnceResult {
  return tx(doc, origin, () => {
    const conflict = sectionOnceProblem(doc, id, origin);
    if (conflict) throw new Error(`agentEnsureSectionOnce: ${conflict}`);
    const ids = [...new Set(input.nodeIds)], exists = secs(doc).has(id);
    const name = exists ? "" : groupName(input.name), problem = ids.length || !exists ? setGroupProblem(doc, ids, exists ? id : null) : null;
    if (problem) throw new Error(`agentEnsureSectionOnce: ${problem}`);
    if (!exists) docInternals.put(doc, "sections", { ...docInternals.basePlaced(doc, { id, name, left: 0, top: 0, width: 1, height: 1 }), type: "section", sectionType: "default", autoFitEnabled: true, createdBy: origin });
    const { moved, left } = joinSection(doc, ids, id);
    const refit = refitAutoInPlace(doc, [...left, ...(moved.length || !holdsMembers(doc, id) ? [id] : [])]);
    if (!exists || moved.length || refit.length) touch(doc);
    return { id, status: exists ? "joined" as const : "created" as const, added: moved };
  });
}
export const createdByOrigin = (node: Pick<CanvasItemNode, "createdBy"> | { createdBy?: unknown }, origin: OpOrigin): boolean =>
  typeof node?.createdBy === "string" && node.createdBy === origin;
const inBothMaps = (doc: Y.Doc, id: string) => arts(doc).has(id) && secs(doc).has(id);
const parentOf = (doc: Y.Doc, id: string): unknown => (arts(doc).get(id) ?? secs(doc).get(id))?.get("parentId");
/**
 * True when removing `id` would act on or record an id that is both a canvas node and a group, as when two peers
 * filled one chosen id at once (agentPlaceItemOnce and agentEnsureSectionOnce): the id itself, a node that goes
 * with it, or a node it sits in. Which of the two the removal and its undo mean is unknown, so it is refused
 * before any write.
 */
function ambiguousRemoval(doc: Y.Doc, id: string): boolean {
  if ([id, ...removalCascade(doc, id)].some((n) => inBothMaps(doc, n))) return true;
  const seen = new Set<string>([id]);
  for (let pid = parentOf(doc, id); typeof pid === "string" && !seen.has(pid); pid = parentOf(doc, pid)) {
    if (inBothMaps(doc, pid)) return true;
    seen.add(pid);
  }
  return false;
}
/**
 * The live nodes that removing `ids` the way remove() does (each node with its attached parts at any depth or its
 * frame layers) would leave pointing at a deleted node, listed by the requested id that strands them. A removed
 * group's members are let go, so they are never stranded. A whole item whose parent is a removed item or a removed
 * part is: remove() does not delete it, and the sync gate refuses a node whose parent is gone. Listing the stranded
 * node in the same removal takes it, and what is attached to it, along. Read only.
 */
export function strandedByRemoval(doc: Y.Doc, ids: readonly string[]): { id: string; stranded: string[] }[] {
  const by = new Map<string, string>();
  for (const id of new Set(ids)) {
    if (!arts(doc).has(id)) continue;
    for (const n of [id, ...removalCascade(doc, id)]) if (!by.has(n)) by.set(n, id);
  }
  const out = new Map<string, string[]>();
  for (const map of [arts(doc), secs(doc)]) {
    for (const [cid, m] of map) {
      const pid = m instanceof Y.Map && !by.has(cid) ? m.get("parentId") : undefined, who = typeof pid === "string" ? by.get(pid) : undefined;
      if (who) out.set(who, [...(out.get(who) ?? []), cid]);
    }
  }
  return [...out].map(([id, stranded]) => ({ id, stranded: stranded.sort() }));
}
/** Moves every id whose removal would strand a node from `removed` to `refused`, until none does. */
function refuseStranding(doc: Y.Doc, removed: string[], refused: string[]): void {
  for (let left = strandedByRemoval(doc, removed); left.length; left = strandedByRemoval(doc, removed)) {
    for (const { id } of left) { removed.splice(removed.indexOf(id), 1); refused.push(id); }
  }
}
export function removeOwnNodes(doc: Y.Doc, ids: string[], origin: OpOrigin): { removed: string[]; refused: string[]; cascaded: string[] } {
  return tx(doc, origin, () => {
    const removed: string[] = [], refused: string[] = [];
    for (const id of [...new Set(ids)]) {
      const n = get<Json>(doc, "artboards", id) ?? get<Json>(doc, "sections", id);
      const kids = n?.type === "frame" ? frameChildIds(doc, id).map((c) => get<Json>(doc, "artboards", c)) : [];
      if (n && !ambiguousRemoval(doc, id) && createdByOrigin(n, origin) && n.locked !== true && kids.every((k) => k && createdByOrigin(k, origin) && k.locked !== true) && !lockedPartOf(doc, id)) removed.push(id);
      else refused.push(id);
    }
    refuseStranding(doc, removed, refused);
    const gone = new Set(removed);
    const cascaded = removed.flatMap((id) => removalCascade(doc, id)).filter((id) => !gone.has(id));
    if (removed.length) remove(doc, removed, origin);
    return { removed, refused, cascaded: [...new Set(cascaded)] };
  });
}
export interface RemoveNodesAutonomouslyOptions { ownerAutonomy?: boolean; forceUnlocked?: boolean }
export interface RemoveNodesAutonomouslyResult {
  removed: string[]; refused: string[]; cascaded: string[]; snapshots: NodeSnapshot[];
  /** JSON-safe undo for this call: hand it to restoreRemovedNodes, also after a reload. */
  inverse: NodeRemovalInverse;
}
export function removeNodesAutonomously(
  doc: Y.Doc, ids: string[], origin: OpOrigin, opts: RemoveNodesAutonomouslyOptions = {},
): RemoveNodesAutonomouslyResult {
  const ownerAutonomy = opts.ownerAutonomy === true, forceUnlocked = opts.forceUnlocked === true;
  return tx(doc, origin, () => {
    const removed: string[] = [], refused: string[] = [];
    for (const id of [...new Set(ids)]) {
      const n = get<Json>(doc, "artboards", id) ?? get<Json>(doc, "sections", id);
      if (!n || ambiguousRemoval(doc, id)) { refused.push(id); continue; }
      const kids = n.type === "frame" ? frameChildIds(doc, id).map((c) => get<Json>(doc, "artboards", c)) : [];
      const owned = ownerAutonomy || (createdByOrigin(n, origin) && kids.every((k) => k && createdByOrigin(k, origin)));
      const parentFrame = isNativeNodeType(n.type) && typeof n.parentId === "string" ? get<Json>(doc, "artboards", n.parentId) : undefined;
      const unlocked = forceUnlocked || (n.locked !== true && kids.every((k) => k && k.locked !== true) && !lockedPartOf(doc, id) && !(parentFrame?.type === "frame" && parentFrame.locked === true));
      if (owned && unlocked) removed.push(id);
      else refused.push(id);
    }
    // A node the removal would leave pointing at a deleted node (a whole item inside a removed item, a node
    // attached to a removed part) makes the removal unsyncable and its undo ambiguous: refused before any write.
    refuseStranding(doc, removed, refused);
    const gone = new Set(removed);
    const cascaded = [...new Set(removed.flatMap((id) => removalCascade(doc, id)).filter((id) => !gone.has(id)))];
    const sectionMembers = [...new Set(removed.filter((id) => get<Json>(doc, "sections", id)).flatMap((sid) => values<Json>(doc, "artboards").filter((a) => a.parentId === sid && !gone.has(String(a.id))).map((a) => String(a.id))))];
    const snapshots = getNodeSnapshots(doc, [...removed, ...cascaded, ...sectionMembers]);
    const record = beginNodeRemoval(doc, removed, cascaded);
    if (removed.length) {
      if (forceUnlocked) {
        const lockedIds = [...removed, ...cascaded].filter((id) => (get<Json>(doc, "artboards", id) ?? get<Json>(doc, "sections", id))?.locked === true);
        if (lockedIds.length) setLocked(doc, lockedIds, false, origin);
      }
      remove(doc, removed, origin);
    }
    return { removed, refused, cascaded, snapshots, inverse: record.finish() };
  });
}
export interface AgentEditRefusalOptions { grantFrameIds?: readonly string[]; ownerAutonomy?: boolean }
export function agentEditRefusal(
  doc: Y.Doc, id: string, origin: OpOrigin, selected: readonly string[],
  optsOrGrantFrameIds: AgentEditRefusalOptions | readonly string[] = {},
  ownerAutonomy = false,
): string | null {
  const isGrantList = Array.isArray(optsOrGrantFrameIds);
  const opts = isGrantList ? undefined : (optsOrGrantFrameIds as AgentEditRefusalOptions);
  const grants = isGrantList ? (optsOrGrantFrameIds as readonly string[]) : opts?.grantFrameIds;
  const autonomous = ownerAutonomy || opts?.ownerAutonomy === true;
  const n = get<Json>(doc, "artboards", id) ?? get<Json>(doc, "sections", id);
  if (!n) return `node ${id} not found`;
  if (n.locked === true) return `node ${id} is locked`;
  const parentFrame = typeof n.parentId === "string" ? get<Json>(doc, "artboards", n.parentId) : undefined;
  if (parentFrame?.type === "frame" && parentFrame.locked === true && isNativeNodeType(n.type)) {
    return `node ${id} is in locked frame ${parentFrame.id}`;
  }
  if (createdByOrigin(n, origin) || selected.includes(id)) return null;
  if (autonomous) return null;
  if (grants && frameScopeGrant(doc, id, grants)) return null;
  return `node ${id} was not made by this agent and is not selected`;
}
export interface PlaceholderInput { itemId: string; jobId: string; name: string; width: number; height: number; x?: number; y?: number }
export function placeGenerationPlaceholder(doc: Y.Doc, input: PlaceholderInput, origin: OpOrigin): string {
  if (!(input.width > 0 && input.height > 0)) throw new Error("placeholder width and height must be positive");
  return tx(doc, origin, () => {
    const at = findFreeCentre(doc, { near: { x: input.x ?? anchor(doc).x, y: input.y ?? anchor(doc).y }, width: input.width, height: input.height, gap: PLACEMENT_GAP, exclude: [...secs(doc).keys()] });
    const id = agentPlaceItem(doc, { itemId: input.itemId, itemKind: "image", name: input.name, width: input.width, height: input.height, cache: { title: input.name, cover: null, width: input.width, height: input.height }, x: at.x, y: at.y }, origin);
    patch(doc, "artboards", id, { genJobId: input.jobId, genStatus: "initiated" });
    return id;
  });
}
const nodeForJob = (doc: Y.Doc, jobId: string) => listItemNodes(doc).find((n) => n.genJobId === jobId);
export function setGenerationStatus(doc: Y.Doc, jobId: string, status: GenJobStatus, error: GenErrorCode | null, origin: OpOrigin): void {
  tx(doc, origin, () => { const n = nodeForJob(doc, jobId); if (n) patch(doc, "artboards", n.id, { genStatus: status, genError: status === "failure" ? (error ?? "internal") : undefined }); });
}
export function completeGeneration(doc: Y.Doc, jobId: string, cache: CanvasItemNode["cache"], origin: OpOrigin): void {
  if (!(cache.width > 0 && cache.height > 0)) throw new Error("result width and height must be positive");
  tx(doc, origin, () => {
    const n = nodeForJob(doc, jobId);
    if (!n) return;
    const locked = n.locked === true, scale = Math.min(n.width / cache.width, n.height / cache.height);
    patch(doc, "artboards", n.id, {
      cache: { ...cache, ...(cache.colors ? { colors: [...cache.colors] } : {}) },
      name: locked ? n.name : cache.title,
      width: locked ? n.width : Math.max(BEHAVIOUR.minNodeEdge, cache.width * scale),
      height: locked ? n.height : Math.max(BEHAVIOUR.minNodeEdge, cache.height * scale),
      genJobId: undefined, genStatus: undefined, genError: undefined,
    });
  });
}
