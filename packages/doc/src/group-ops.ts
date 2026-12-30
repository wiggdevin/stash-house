import * as Y from "yjs";
import {
  CANVAS_CARD_NODE_TYPE, CANVAS_SPEC, CanvasItemNodeSchema, LIVE_PANEL_NODE_TYPE, REFERENCE_NOTE_MAX,
  ReferenceRoleSchema, cardSize, isNativeNodeType,
  type CanvasItemNode, type ItemKind, type ReferenceRole,
} from "@stash/schema";
import { assertOrigin, cleanParts, createSection, docInternals, groupName, type OpOrigin } from "./ops.ts";
import { BEHAVIOUR } from "./schema.ts";
import { arts, BOX_KEYS, containerLockProblem, deletedGroup, groupHoldsMembers, groupIsFit, memberExtents, parentIndex, refitAutoInPlace, secs } from "./group-bounds.ts";

export { BOX_KEYS, GROUP_PAD, containerLockProblem, deletedGroup, groupAbove, groupIsFit, groupMemberIds, liveGroupOf, parentIndex, type BoxOverlay } from "./group-bounds.ts";

const { tx, patch, patchTouch, stamp, touch, byOrder, writeParent } = docInternals;
export interface ReferencePatch { referenceNote?: string | null; referenceRole?: ReferenceRole | null }
export function referenceTargetProblem(doc: Y.Doc, id: string): string | null {
  const m = arts(doc).get(id);
  if (!(m instanceof Y.Map)) return secs(doc).has(id) ? `${id} is a group; notes go on its members` : `node ${id} not found`;
  const t = m.get("type");
  if (t !== "item" && t !== "layer") return `node ${id} is not an item or a media layer`;
  return m.get("locked") === true ? `node ${id} is locked` : containerLockProblem(doc, m.get("parentId"));
}
function referenceFields(p: unknown): Record<string, unknown> {
  if (p === null || typeof p !== "object" || Array.isArray(p)) throw new Error("setReference: the patch must be an object");
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) {
    if (k !== "referenceNote" && k !== "referenceRole") throw new Error(`setReference: unknown key ${JSON.stringify(k)}`);
    if (v === undefined) continue;
    if (k === "referenceNote") {
      if (v === null) fields.referenceNote = undefined;
      else if (typeof v !== "string") throw new Error("setReference: referenceNote must be a string or null");
      else { const t = v.trim(); if (t.length > REFERENCE_NOTE_MAX) throw new Error(`setReference: a note is at most ${REFERENCE_NOTE_MAX} characters`); fields.referenceNote = t || undefined; }
    } else if (v === null) fields.referenceRole = undefined;
    else { const r = ReferenceRoleSchema.safeParse(v); if (!r.success) throw new Error(`setReference: unknown role ${JSON.stringify(v)}`); fields.referenceRole = r.data; }
  }
  if (!Object.keys(fields).length) throw new Error("setReference: the patch is empty");
  return fields;
}
export function setReference(doc: Y.Doc, nodeId: string, p: ReferencePatch, origin: OpOrigin): boolean {
  assertOrigin(origin);
  const fields = referenceFields(p), problem = referenceTargetProblem(doc, nodeId);
  if (problem) throw new Error(`setReference: ${problem}`);
  const m = arts(doc).get(nodeId)!;
  for (const [k, v] of Object.entries(fields)) if (v === undefined ? !m.has(k) : m.get(k) === v) delete fields[k];
  if (!Object.keys(fields).length) return false;
  patchTouch(doc, "artboards", nodeId, fields, origin);
  return true;
}
export function groupMemberProblem(doc: Y.Doc, id: string): string | null {
  if (secs(doc).has(id)) return `${id} is a group; groups do not nest`;
  const m = arts(doc).get(id);
  if (!(m instanceof Y.Map)) return `node ${id} not found`;
  const t = m.get("type");
  if (isNativeNodeType(t)) return `${id} is a frame layer; it stays in its frame`;
  if (t === "item") {
    const pid = m.get("parentId");
    if (typeof pid === "string" && !secs(doc).has(pid) && !deletedGroup(doc, pid)) return `${id} is an attached part; it goes with its item`;
  } else if (t !== "frame" && t !== CANVAS_CARD_NODE_TYPE && t !== LIVE_PANEL_NODE_TYPE) return `${id} cannot go into a group`;
  return m.get("locked") === true ? `node ${id} is locked` : null;
}
const groupProblem = (doc: Y.Doc, id: string): string | null => {
  const s = secs(doc).get(id);
  return !(s instanceof Y.Map) ? `group ${id} not found` : s.get("locked") === true ? `group ${id} is locked` : null;
};
export function setGroupProblem(doc: Y.Doc, ids: readonly string[], sectionId: string | null): string | null {
  if (!Array.isArray(ids) || !ids.length) return "no nodes given";
  const g0 = sectionId !== null ? groupProblem(doc, sectionId) : null;
  if (g0) return g0;
  for (const id of ids) {
    if (typeof id !== "string") return "node ids must be strings";
    const p = groupMemberProblem(doc, id);
    if (p) return p;
    const pid = arts(doc).get(id)!.get("parentId");
    if (typeof pid === "string" && pid !== sectionId && secs(doc).has(pid)) { const g = groupProblem(doc, pid); if (g) return g; }
  }
  return null;
}
function regroup(doc: Y.Doc, ids: readonly string[], sectionId: string | null): string[] {
  const changed: string[] = [], touched = new Set<string>();
  for (const id of new Set(ids)) {
    const cur = arts(doc).get(id)!.get("parentId") ?? null;
    if (cur === sectionId) continue;
    writeParent(doc, id, sectionId); changed.push(id);
    if (typeof cur === "string") touched.add(cur);
    if (sectionId) touched.add(sectionId);
  }
  if (touched.size) refitAutoInPlace(doc, touched);
  return changed;
}
export function setGroup(doc: Y.Doc, ids: readonly string[], sectionId: string | null, origin: OpOrigin): string[] {
  assertOrigin(origin);
  const problem = setGroupProblem(doc, ids, sectionId);
  if (problem) throw new Error(`setGroup: ${problem}`);
  return tx(doc, origin, () => { const changed = regroup(doc, ids, sectionId); if (changed.length) touch(doc); return changed; });
}
export function groupNodes(doc: Y.Doc, ids: readonly string[], name: string | undefined, origin: OpOrigin): string {
  assertOrigin(origin);
  const clean = groupName(name ?? "Group"), unique = [...new Set(ids)], problem = setGroupProblem(doc, unique, null);
  if (problem) throw new Error(`groupNodes: ${problem}`);
  return tx(doc, origin, () => {
    const sid = createSection(doc, { left: 0, top: 0, width: 1, height: 1, name: clean }, origin);
    patch(doc, "sections", sid, { autoFitEnabled: true, ...stamp(origin) });
    regroup(doc, unique, sid); touch(doc);
    return sid;
  });
}
/**
 * Refits every auto-fit, unlocked group (or only `sectionIds`) whose box no longer holds its members, and returns
 * the groups it refit. Two peers that change a group's members at once (an undo putting a member back while
 * another peer moves or adds one) each fit the group to the members they saw, and Yjs keeps each box key from
 * one of them, so the merged box can miss members. Run on the merged document, this keeps every member where
 * the peers left it and fits the box to all of them. A box that already holds its members, one the person made
 * larger included, is left alone, so a repeat writes nothing, and peers that run it at once write the same box.
 */
export function refitStaleGroups(doc: Y.Doc, origin: OpOrigin, sectionIds?: readonly string[]): string[] {
  assertOrigin(origin);
  const index = parentIndex(doc);
  const stale = [...new Set(sectionIds ?? [...secs(doc).keys()])].filter((sid) => {
    const s = secs(doc).get(sid);
    return s instanceof Y.Map && s.get("autoFitEnabled") === true && s.get("locked") !== true && !groupHoldsMembers(doc, sid, index);
  });
  if (!stale.length) return [];
  return tx(doc, origin, () => { const out = refitAutoInPlace(doc, stale, index); if (out.length) touch(doc); return out; });
}
/**
 * Fits each auto-fit, unlocked group of `sectionIds` exactly to its members, in one transaction, and returns the groups it
 * changed. Unlike refitStaleGroups it also shrinks a box that holds its members but is larger than their fit: it is what
 * a member move gives the group on a single client. A sync server writes it for a group whose merged box is not the box
 * the same edits give one after another (apps/sync groupRefit). A repeat writes nothing.
 */
export function refitGroups(doc: Y.Doc, origin: OpOrigin, sectionIds: readonly string[]): string[] {
  assertOrigin(origin);
  const index = parentIndex(doc);
  const ids = [...new Set(sectionIds)].filter((sid) => {
    const s = secs(doc).get(sid);
    return s instanceof Y.Map && s.get("autoFitEnabled") === true && s.get("locked") !== true && !groupIsFit(doc, sid, index);
  });
  if (!ids.length) return [];
  return tx(doc, origin, () => { const out = refitAutoInPlace(doc, ids, index); if (out.length) touch(doc); return out; });
}
/**
 * Sets a group's own box keys (BOX_KEYS: left, top, width, height, scaleX, scaleY) to `values` where the group holds
 * another value, in one transaction, and returns the keys it wrote. Keys outside the box and values that are not finite
 * numbers are ignored; a locked group, or one that is not there, is left alone. A sync server writes it when a person's
 * size set by hand arrives after a fit another person made at the same time and Yjs kept the fit's value (apps/sync
 * groupRefit): on one client the size set last stands. A repeat writes nothing.
 */
export function setGroupBox(doc: Y.Doc, origin: OpOrigin, sectionId: string, values: ReadonlyMap<string, unknown>): string[] {
  assertOrigin(origin);
  const s = secs(doc).get(sectionId);
  if (!(s instanceof Y.Map) || s.get("locked") === true) return [];
  const want = [...values].filter(([k, v]) => BOX_KEYS.has(k) && typeof v === "number" && Number.isFinite(v) && s.get(k) !== v);
  if (!want.length) return [];
  return tx(doc, origin, () => { for (const [k, v] of want) s.set(k, v); touch(doc); return want.map(([k]) => k); });
}
/** A group's members and the space each takes, in a form two states can compare. */
const membersKey = (doc: Y.Doc, sid: string, index: Map<string, string[]>): string =>
  secs(doc).has(sid) ? JSON.stringify(memberExtents(doc, sid, index).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : "";
/**
 * The auto-fit, unlocked groups of `after` whose members changed since `before` (one moved, resized, joined or left,
 * or its layers or attached parts did) and whose box no longer holds them: what a sync server refits after it applies
 * a peer's update (see refitStaleGroups). A member that joined within the old space counts, since the update that
 * brought it can also carry its peer's older box. A group whose box alone changed, with the same members in the same
 * places, is not listed, so a size set by hand is kept. Read only.
 */
export function staleGroupsAfterUpdate(before: Y.Doc, after: Y.Doc): string[] {
  const was = parentIndex(before), now = parentIndex(after), out: string[] = [];
  for (const [sid, s] of secs(after)) {
    if (!(s instanceof Y.Map) || s.get("autoFitEnabled") !== true || s.get("locked") === true) continue;
    if (membersKey(before, sid, was) === membersKey(after, sid, now)) continue;
    if (!groupHoldsMembers(after, sid, now)) out.push(sid);
  }
  return out;
}
export function renameGroup(doc: Y.Doc, sectionId: string, name: string, origin: OpOrigin): void {
  assertOrigin(origin);
  const clean = groupName(name), problem = groupProblem(doc, sectionId);
  if (problem) throw new Error(`renameGroup: ${problem}`);
  patchTouch(doc, "sections", sectionId, { name: clean }, origin);
}
export function ungroup(doc: Y.Doc, sectionId: string, origin: OpOrigin): string[] {
  assertOrigin(origin);
  const problem = groupProblem(doc, sectionId);
  if (problem) throw new Error(`ungroup: ${problem}`);
  return tx(doc, origin, () => {
    const members = parentIndex(doc).get(sectionId) ?? [];
    for (const id of members) writeParent(doc, id, null);
    secs(doc).delete(sectionId); touch(doc);
    return [...members];
  });
}
export interface GroupInfo {
  id: string; name: string; bounds: { left: number; top: number; width: number; height: number };
  memberIds: string[]; locked: boolean; autoFitEnabled: boolean;
}
export function listGroups(doc: Y.Doc): GroupInfo[] {
  const index = parentIndex(doc), out: (GroupInfo & { orderIndex: string })[] = [];
  for (const [id, s] of secs(doc)) {
    if (!(s instanceof Y.Map)) continue;
    const n = (k: string, d: number) => (typeof s.get(k) === "number" ? (s.get(k) as number) : d);
    out.push({ id, name: String(s.get("name") ?? ""), bounds: { left: n("left", 0), top: n("top", 0), width: n("width", 0) * n("scaleX", 1), height: n("height", 0) * n("scaleY", 1) }, memberIds: [...(index.get(id) ?? [])], locked: s.get("locked") === true, autoFitEnabled: s.get("autoFitEnabled") === true, orderIndex: String(s.get("orderIndex") ?? "") });
  }
  return out.sort(byOrder).map(({ orderIndex: _o, ...g }) => g);
}
export interface ReplaceItemInput { itemId: string; itemKind: ItemKind; name?: string; cache: CanvasItemNode["cache"]; parts?: string[] }
export function replaceItemProblem(doc: Y.Doc, id: string): string | null {
  const m = arts(doc).get(id);
  if (!(m instanceof Y.Map) || m.get("type") !== "item") return `item node ${id} not found`;
  if (m.get("locked") === true) return `node ${id} is locked`;
  if (m.get("part") != null) return `${id} is a part; replace its item instead`;
  if (m.get("genJobId") != null) return `${id} is still generating`;
  if (m.get("subdocGuid") != null || m.get("embedded") != null) return `${id} holds its own copy`;
  const lock = containerLockProblem(doc, m.get("parentId"));
  if (lock) return lock;
  for (const c of parentIndex(doc).get(id) ?? []) {
    const cm = arts(doc).get(c);
    if (cm instanceof Y.Map && cm.get("type") === "item" && !cm.get("detachedFrom")) return `${id} is exploded; collapse it first`;
  }
  return null;
}
export function replaceItemNode(doc: Y.Doc, nodeId: string, item: ReplaceItemInput, origin: OpOrigin): string {
  assertOrigin(origin);
  const problem = replaceItemProblem(doc, nodeId);
  if (problem) throw new Error(`replaceItemNode: ${problem}`);
  const spec = CANVAS_SPEC[item?.itemKind];
  if (!item?.itemId || !spec) throw new Error("replaceItemNode: itemId and a known itemKind are required");
  const m = arts(doc).get(nodeId)!, cw = item.cache?.width > 0 ? item.cache.width : null, ch = item.cache?.height > 0 ? item.cache.height : null;
  const card = cardSize(cw, ch), aspect = cw && ch ? cw / ch : card.cardWidth / card.cardHeight, edge = Math.max(Number(m.get("width")), Number(m.get("height")));
  const width = Math.max(BEHAVIOUR.minNodeEdge, aspect >= 1 ? edge : edge * aspect), height = Math.max(BEHAVIOUR.minNodeEdge, aspect >= 1 ? edge / aspect : edge);
  const title = String(item.cache?.title ?? item.name ?? item.itemId);
  const fields: Record<string, unknown> = {
    itemId: item.itemId, itemKind: item.itemKind, name: (item.name ?? title).slice(0, 200),
    cache: { title, cover: item.cache?.cover ?? null, width: cw ?? width, height: ch ?? height, ...(item.cache?.colors ? { colors: [...item.cache.colors] } : {}) },
    parts: cleanParts(item.parts), width, height, media: undefined, mediaKind: undefined,
  };
  for (const k of m.keys()) if (/^view[A-Z]/.test(k) && !spec.viewKeys.includes(k)) fields[k] = undefined;
  const next = { ...(m.toJSON() as Record<string, unknown>), ...fields };
  for (const [k, v] of Object.entries(fields)) if (v === undefined) delete next[k];
  const parsed = CanvasItemNodeSchema.safeParse(next);
  if (!parsed.success) throw new Error(`replaceItemNode: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`);
  return tx(doc, origin, () => {
    if (item.itemId !== m.get("itemId")) m.set("itemBy", origin);
    for (const [k, v] of Object.entries(fields)) { if (v === undefined) { if (m.has(k)) m.delete(k); } else m.set(k, v); }
    const pid = m.get("parentId");
    if (typeof pid === "string") refitAutoInPlace(doc, [pid]);
    touch(doc);
    return nodeId;
  });
}
