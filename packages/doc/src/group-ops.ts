/**
 * Reference notes and groups (2026-12-12). A note and a role live on the placement: an item node, or a media layer in a
 * frame. Groups are sections: no new map, no nesting. Same rules as ops.ts: each op is one transaction (one undo step),
 * every input is checked before the first write, and reads use Y.Map.get, not a whole-map toJSON.
 *
 * Gestures: setGroup and refitGroups only set keys on maps that already exist (a member's parentId, a group's bounds),
 * so the canvas can run them inside a move gesture (beginMoveGesture) before `end()`: the move, the regroup and the
 * refit are one undo step, and `takeBack` puts all of them back.
 */
import * as Y from "yjs";
import {
  CANVAS_CARD_NODE_TYPE,
  CANVAS_SPEC,
  CanvasItemNodeSchema,
  LIVE_PANEL_NODE_TYPE,
  REFERENCE_NOTE_MAX,
  ReferenceRoleSchema,
  cardSize,
  isNativeNodeType,
  type CanvasItemNode,
  type ItemKind,
  type ReferenceRole,
} from "@stash/schema";
import { assertOrigin, cleanParts, createSection, docInternals, groupName, type OpOrigin } from "./ops.ts";
import { BEHAVIOUR } from "./schema.ts";
import { containerLockProblem, deletedGroup, fitBox, fitSectionInPlace, groupExtent, parentIndex, refitAutoInPlace } from "./group-bounds.ts";

export { GROUP_PAD, containerLockProblem, deletedGroup, groupAbove, groupMemberIds, liveGroupOf } from "./group-bounds.ts";

const { tx, patch, touch } = docInternals;
type YM = Y.Map<unknown>;
const arts = (doc: Y.Doc) => doc.getMap<YM>("artboards");
const secs = (doc: Y.Doc) => doc.getMap<YM>("sections");

/** Name a new group gets when none is given. */
export const GROUP_DEFAULT_NAME = "Group";

// ---------- reference notes ----------

/** A note and role change. An omitted key stays as it is; null clears it (the key is deleted). */
export interface ReferencePatch {
  referenceNote?: string | null;
  referenceRole?: ReferenceRole | null;
}

/** Why node `id` cannot take a reference note (missing, locked, or neither an item node nor a media layer), or null. */
export function referenceTargetProblem(doc: Y.Doc, id: string): string | null {
  const m = arts(doc).get(id);
  if (!(m instanceof Y.Map)) return secs(doc).has(id) ? `${id} is a group; notes go on its members` : `node ${id} not found`;
  const t = m.get("type");
  if (t !== "item" && t !== "layer") return `node ${id} is not an item or a media layer`;
  if (m.get("locked") === true) return `node ${id} is locked`;
  return containerLockProblem(doc, m.get("parentId"));
}

/** The checked key changes for a ReferencePatch (undefined = delete). Throws on any bad input. */
function referenceFields(p: unknown): Record<string, unknown> {
  if (p === null || typeof p !== "object" || Array.isArray(p)) throw new Error("setReference: the patch must be an object");
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) {
    if (k !== "referenceNote" && k !== "referenceRole") throw new Error(`setReference: unknown key ${JSON.stringify(k)}`);
    if (v === undefined) continue;
    if (k === "referenceNote") {
      if (v === null) fields.referenceNote = undefined;
      else if (typeof v !== "string") throw new Error("setReference: referenceNote must be a string or null");
      else {
        const t = v.trim();
        // An emptied note box clears the note, as null does.
        if (t.length > REFERENCE_NOTE_MAX) throw new Error(`setReference: a note is at most ${REFERENCE_NOTE_MAX} characters`);
        fields.referenceNote = t || undefined;
      }
    } else if (v === null) fields.referenceRole = undefined;
    else {
      const r = ReferenceRoleSchema.safeParse(v);
      if (!r.success) throw new Error(`setReference: unknown role ${JSON.stringify(v)}`);
      fields.referenceRole = r.data;
    }
  }
  if (!Object.keys(fields).length) throw new Error("setReference: the patch is empty");
  return fields;
}

/**
 * Set, change or clear the reference note and role on an item node or a media layer. The note is trimmed (1..2000
 * characters; an empty one clears it). A role without a note is allowed. Refuses a locked or missing node and a node
 * in a locked frame or group. Returns false when nothing changed (nothing is written).
 */
export function setReference(doc: Y.Doc, nodeId: string, p: ReferencePatch, origin: OpOrigin): boolean {
  assertOrigin(origin);
  const fields = referenceFields(p);
  const problem = referenceTargetProblem(doc, nodeId);
  if (problem) throw new Error(`setReference: ${problem}`);
  // A change that changes nothing (clearing an absent note, the same role again) writes nothing (review BLOCK 5).
  const m = arts(doc).get(nodeId)!;
  for (const [k, v] of Object.entries(fields)) if (v === undefined ? !m.has(k) : m.get(k) === v) delete fields[k];
  if (!Object.keys(fields).length) return false;
  tx(doc, origin, () => {
    patch(doc, "artboards", nodeId, fields);
    touch(doc);
  });
  return true;
}

// ---------- groups ----------

/**
 * Why node `id` cannot be a group member, or null: top-level items, detached parts, frames, cards and panels can be;
 * an attached part (it goes with its item), a frame layer, a group, a locked or a missing node cannot.
 */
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
  if (m.get("locked") === true) return `node ${id} is locked`;
  return null;
}

const groupProblem = (doc: Y.Doc, id: string): string | null => {
  const s = secs(doc).get(id);
  if (!(s instanceof Y.Map)) return `group ${id} not found`;
  return s.get("locked") === true ? `group ${id} is locked` : null;
};

/**
 * Why `ids` cannot move into group `sectionId` (null: out of any group), or null. Pure: the canvas can ask before a
 * drop. A locked source or target group refuses; so does every node groupMemberProblem refuses.
 */
export function setGroupProblem(doc: Y.Doc, ids: readonly string[], sectionId: string | null): string | null {
  if (!Array.isArray(ids) || !ids.length) return "no nodes given";
  if (sectionId !== null) {
    const g = groupProblem(doc, sectionId);
    if (g) return g;
  }
  for (const id of ids) {
    if (typeof id !== "string") return "node ids must be strings";
    const p = groupMemberProblem(doc, id);
    if (p) return p;
    const pid = arts(doc).get(id)!.get("parentId");
    if (typeof pid === "string" && pid !== sectionId && secs(doc).has(pid)) {
      const g = groupProblem(doc, pid);
      if (g) return g;
    }
  }
  return null;
}

/**
 * Set a node's group as a whole membership: `type`, `parentId` and `orderIndex` are written together even when two of
 * them do not change, as applyMembership does, so a peer's concurrent frame move and this regroup resolve to one
 * peer's whole membership (review BLOCK 1). Inside a transaction.
 */
function writeMembership(m: YM, parentId: string | null): void {
  m.set("type", m.get("type"));
  m.set("parentId", parentId);
  if (m.get("orderIndex") !== undefined) m.set("orderIndex", m.get("orderIndex"));
}

/** Re-parent ids and refit the groups they left or joined. Inside a transaction. Returns the ids that changed. */
function regroup(doc: Y.Doc, ids: readonly string[], sectionId: string | null): string[] {
  const changed: string[] = [];
  const touched = new Set<string>();
  for (const id of new Set(ids)) {
    const m = arts(doc).get(id)!;
    const cur = m.get("parentId") ?? null;
    if (cur === sectionId) continue;
    writeMembership(m, sectionId);
    changed.push(id);
    if (typeof cur === "string") touched.add(cur);
    if (sectionId) touched.add(sectionId);
  }
  if (touched.size) refitAutoInPlace(doc, touched);
  return changed;
}

/**
 * Move nodes into group `sectionId`, between groups, or out of every group (null). Groups that fit their members
 * (autoFitEnabled) refit; an emptied group keeps its last bounds. Returns the ids whose group changed.
 */
export function setGroup(doc: Y.Doc, ids: readonly string[], sectionId: string | null, origin: OpOrigin): string[] {
  assertOrigin(origin);
  const problem = setGroupProblem(doc, ids, sectionId);
  if (problem) throw new Error(`setGroup: ${problem}`);
  return tx(doc, origin, () => {
    const changed = regroup(doc, ids, sectionId);
    if (changed.length) touch(doc);
    return changed;
  });
}

/**
 * Wrap nodes in a new group that fits them (autoFitEnabled true) and return its id. Members may come from another
 * group. The name is trimmed, 1..200 characters, "Group" when omitted. An agent's group gets `createdBy`.
 */
export function groupNodes(doc: Y.Doc, ids: readonly string[], name: string | undefined, origin: OpOrigin): string {
  assertOrigin(origin);
  const clean = groupName(name ?? GROUP_DEFAULT_NAME);
  const unique = [...new Set(ids)];
  const problem = setGroupProblem(doc, unique, null);
  if (problem) throw new Error(`groupNodes: ${problem}`);
  return tx(doc, origin, () => {
    const sid = createSection(doc, { left: 0, top: 0, width: 1, height: 1, name: clean }, origin);
    patch(doc, "sections", sid, { autoFitEnabled: true, ...(origin.startsWith("agent:") ? { createdBy: origin } : {}) });
    // regroup refits the new group (autoFitEnabled) with the groups the members left.
    regroup(doc, unique, sid);
    touch(doc);
    return sid;
  });
}

/** Rename a group (trimmed, 1..200 characters). Refuses a locked or missing group. */
export function renameGroup(doc: Y.Doc, sectionId: string, name: string, origin: OpOrigin): void {
  assertOrigin(origin);
  const clean = groupName(name);
  const problem = groupProblem(doc, sectionId);
  if (problem) throw new Error(`renameGroup: ${problem}`);
  tx(doc, origin, () => {
    patch(doc, "sections", sectionId, { name: clean });
    touch(doc);
  });
}

/** Dissolve a group: its members stay where they are, ungrouped. Refuses a locked or missing group. Returns the members. */
export function ungroup(doc: Y.Doc, sectionId: string, origin: OpOrigin): string[] {
  assertOrigin(origin);
  const problem = groupProblem(doc, sectionId);
  if (problem) throw new Error(`ungroup: ${problem}`);
  return tx(doc, origin, () => {
    const members = parentIndex(doc).get(sectionId) ?? [];
    for (const id of members) writeMembership(arts(doc).get(id)!, null);
    secs(doc).delete(sectionId);
    touch(doc);
    return [...members];
  });
}

/** Box (centre left/top, width, height) that fits a group's members with GROUP_PAD, or null for an empty group. */
export function groupBounds(doc: Y.Doc, sectionId: string): { left: number; top: number; width: number; height: number } | null {
  if (!secs(doc).has(sectionId)) throw new Error(`group ${sectionId} not found`);
  const e = groupExtent(doc, sectionId, parentIndex(doc));
  return e ? fitBox(e) : null;
}

/** Fit a group to its members now (whatever autoFitEnabled says). False for an empty group: it keeps its bounds. */
export function fitGroup(doc: Y.Doc, sectionId: string, origin: OpOrigin): boolean {
  assertOrigin(origin);
  const problem = groupProblem(doc, sectionId);
  if (problem) throw new Error(`fitGroup: ${problem}`);
  return tx(doc, origin, () => {
    const wrote = fitSectionInPlace(doc, sectionId, parentIndex(doc));
    if (wrote) touch(doc);
    return wrote;
  });
}

/**
 * Refit the autoFitEnabled groups that hold `ids` (a group id counts as itself), for example after a move inside a
 * group. Locked and missing groups are skipped. Returns the groups that changed.
 */
export function refitGroups(doc: Y.Doc, ids: readonly string[], origin: OpOrigin): string[] {
  assertOrigin(origin);
  const sids = new Set<string>();
  for (const id of ids) {
    if (secs(doc).has(id)) sids.add(id);
    const pid = arts(doc).get(id)?.get("parentId");
    if (typeof pid === "string" && secs(doc).has(pid)) sids.add(pid);
  }
  if (!sids.size) return [];
  return tx(doc, origin, () => {
    const out = refitAutoInPlace(doc, sids);
    if (out.length) touch(doc);
    return out;
  });
}

/** One group as the UI and agents see it. `bounds` is the stored box: centre left/top, width and height in world units. */
export interface GroupInfo {
  id: string;
  name: string;
  bounds: { left: number; top: number; width: number; height: number };
  memberIds: string[];
  locked: boolean;
  autoFitEnabled: boolean;
}

/** Every group with its members, back to front. One pass over the nodes for all groups. */
export function listGroups(doc: Y.Doc): GroupInfo[] {
  const index = parentIndex(doc);
  const out: (GroupInfo & { orderIndex: string })[] = [];
  for (const [id, s] of secs(doc)) {
    if (!(s instanceof Y.Map)) continue;
    const n = (k: string, d: number) => (typeof s.get(k) === "number" ? (s.get(k) as number) : d);
    out.push({
      id,
      name: String(s.get("name") ?? ""),
      bounds: { left: n("left", 0), top: n("top", 0), width: n("width", 0) * n("scaleX", 1), height: n("height", 0) * n("scaleY", 1) },
      memberIds: [...(index.get(id) ?? [])],
      locked: s.get("locked") === true,
      autoFitEnabled: s.get("autoFitEnabled") === true,
      orderIndex: String(s.get("orderIndex") ?? ""),
    });
  }
  out.sort((a, b) => (a.orderIndex < b.orderIndex ? -1 : a.orderIndex > b.orderIndex ? 1 : a.id < b.id ? -1 : 1));
  return out.map(({ orderIndex: _o, ...g }) => g);
}

// ---------- replace ----------

/** The library item a node should show instead (from the library read, as for placeItem). */
export interface ReplaceItemInput {
  itemId: string;
  itemKind: ItemKind;
  /** Node name; the cache title when omitted. */
  name?: string;
  cache: CanvasItemNode["cache"];
  parts?: string[];
}

/** Why item node `id` cannot show another item, or null. */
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

/**
 * Make item node `nodeId` show another library item in place: it keeps its id, centre, group, display, note, role,
 * lock and createdBy. Its size takes the new item's aspect inside the old longest edge; view keys the new kind does
 * not know are dropped. The cover must be the item's own (the sync gate checks it). Returns the node id.
 */
export function replaceItemNode(doc: Y.Doc, nodeId: string, item: ReplaceItemInput, origin: OpOrigin): string {
  assertOrigin(origin);
  const problem = replaceItemProblem(doc, nodeId);
  if (problem) throw new Error(`replaceItemNode: ${problem}`);
  const spec = CANVAS_SPEC[item?.itemKind];
  if (!item?.itemId || !spec) throw new Error("replaceItemNode: itemId and a known itemKind are required");
  const m = arts(doc).get(nodeId)!;
  const cw = item.cache?.width > 0 ? item.cache.width : null;
  const ch = item.cache?.height > 0 ? item.cache.height : null;
  const card = cardSize(cw, ch);
  const aspect = cw && ch ? cw / ch : card.cardWidth / card.cardHeight;
  const edge = Math.max(Number(m.get("width")), Number(m.get("height")));
  const width = Math.max(BEHAVIOUR.minNodeEdge, aspect >= 1 ? edge : edge * aspect);
  const height = Math.max(BEHAVIOUR.minNodeEdge, aspect >= 1 ? edge / aspect : edge);
  const title = String(item.cache?.title ?? item.name ?? item.itemId);
  const fields: Record<string, unknown> = {
    itemId: item.itemId,
    itemKind: item.itemKind,
    name: (item.name ?? title).slice(0, 200),
    cache: {
      title,
      cover: item.cache?.cover ?? null,
      width: cw ?? width,
      height: ch ?? height,
      ...(item.cache?.colors ? { colors: [...item.cache.colors] } : {}),
    },
    parts: cleanParts(item.parts),
    width,
    height,
    // Left over from a layer move: a card has no media of its own.
    media: undefined,
    mediaKind: undefined,
  };
  for (const k of m.keys()) if (/^view[A-Z]/.test(k) && !spec.viewKeys.includes(k)) fields[k] = undefined;
  const next = { ...(m.toJSON() as Record<string, unknown>), ...fields };
  for (const [k, v] of Object.entries(fields)) if (v === undefined) delete next[k];
  const parsed = CanvasItemNodeSchema.safeParse(next);
  if (!parsed.success) throw new Error(`replaceItemNode: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`);
  return tx(doc, origin, () => {
    // The binding is one unit: every key is written even when unchanged, so two peers replacing the same node at once
    // merge to one peer's item, kind, cache and size, never a mix (review BLOCK 3). Removed keys are deleted.
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) {
        if (m.has(k)) m.delete(k);
      } else m.set(k, v);
    }
    const pid = m.get("parentId");
    if (typeof pid === "string") refitAutoInPlace(doc, [pid]);
    touch(doc);
    return nodeId;
  });
}
