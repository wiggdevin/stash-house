/**
 * Group (section) membership and fit, read straight from the shared maps (2026-12-12 reference notes and groups).
 * No import from ops.ts, so ops.ts (duplicate) and group-ops.ts can both use it. Reads use Y.Map.get, never toJSON:
 * an item node can carry a large embedded copy.
 */
import * as Y from "yjs";
import { WORLD_LIMIT, isNativeNodeType } from "@stash/schema";

type YM = Y.Map<unknown>;

/** Space between a group's edge and its members when it fits them, world units. */
export const GROUP_PAD = 40;

/** Axis-aligned extent: x0,y0 top-left, x1,y1 bottom-right, world units. @internal */
export interface Extent {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const arts = (doc: Y.Doc) => doc.getMap<YM>("artboards");
const num = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);

/** A node's extent (its rotation is not counted: groups are axis-aligned boxes). @internal */
export function extentOf(m: YM): Extent {
  const w = num(m.get("width")) * num(m.get("scaleX"), 1);
  const h = num(m.get("height")) * num(m.get("scaleY"), 1);
  const cx = num(m.get("left"));
  const cy = num(m.get("top"));
  return { x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 };
}

const grow = (a: Extent | null, b: Extent): Extent =>
  a ? { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) } : { ...b };

/**
 * True when `id` names a group (section) that was deleted. A peer may add a node to a group while another peer
 * ungroups it; the merged node then names a group that is gone and reads as ungrouped (review BLOCK 2). Yjs keeps the
 * deleted entry under its key in the root map, so this tells a deleted group from a deleted item node.
 */
export function deletedGroup(doc: Y.Doc, id: unknown): boolean {
  if (typeof id !== "string") return false;
  const secs = doc.getMap("sections");
  if (secs.has(id)) return false;
  const item = (secs as unknown as { _map: Map<string, { deleted: boolean }> })._map.get(id);
  return item !== undefined && item.deleted;
}

/** The live group a parentId names, or null (no parent, an item parent, or a deleted group). */
export function liveGroupOf(doc: Y.Doc, pid: unknown): string | null {
  return typeof pid === "string" && doc.getMap("sections").has(pid) ? pid : null;
}

/** parentId -> ids of the artboard entries that name it, built in one pass over the artboards. @internal */
export function parentIndex(doc: Y.Doc): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [id, m] of arts(doc)) {
    if (!(m instanceof Y.Map)) continue;
    const pid = m.get("parentId");
    if (typeof pid !== "string") continue;
    const list = out.get(pid);
    if (list) list.push(id);
    else out.set(pid, [id]);
  }
  return out;
}

/**
 * What goes with member `id` when its group is measured: an item's attached parts (not its detached copies) and a
 * frame's layers.
 */
function riders(doc: Y.Doc, id: string, m: YM, index: Map<string, string[]>): YM[] {
  const type = m.get("type");
  const out: YM[] = [];
  for (const c of index.get(id) ?? []) {
    const cm = arts(doc).get(c);
    if (!(cm instanceof Y.Map)) continue;
    if (type === "item" && cm.get("type") === "item" && !cm.get("detachedFrom")) out.push(cm);
    else if (type === "frame" && isNativeNodeType(cm.get("type"))) out.push(cm);
  }
  return out;
}

/** Ids of a group's members, in map order. `index` comes from parentIndex. */
export function groupMemberIds(doc: Y.Doc, sectionId: string, index: Map<string, string[]> = parentIndex(doc)): string[] {
  return [...(index.get(sectionId) ?? [])];
}

/** The union of the members' extents (attached parts and frame layers included), or null for an empty group. @internal */
export function groupExtent(doc: Y.Doc, sectionId: string, index: Map<string, string[]>): Extent | null {
  let e: Extent | null = null;
  for (const id of index.get(sectionId) ?? []) {
    const m = arts(doc).get(id);
    if (!(m instanceof Y.Map)) continue;
    e = grow(e, extentOf(m));
    for (const r of riders(doc, id, m, index)) e = grow(e, extentOf(r));
  }
  return e;
}

/** Section bounds (centre left/top, width, height) that wrap `e` with GROUP_PAD, inside the world. @internal */
export function fitBox(e: Extent): { left: number; top: number; width: number; height: number } {
  const x0 = e.x0 - GROUP_PAD,
    x1 = e.x1 + GROUP_PAD,
    y0 = e.y0 - GROUP_PAD,
    y1 = e.y1 + GROUP_PAD;
  const clamp = (v: number, max: number) => Math.min(max, Math.max(-max, v));
  return {
    left: clamp((x0 + x1) / 2, WORLD_LIMIT),
    top: clamp((y0 + y1) / 2, WORLD_LIMIT),
    width: Math.min(WORLD_LIMIT, Math.max(1, x1 - x0)),
    height: Math.min(WORLD_LIMIT, Math.max(1, y1 - y0)),
  };
}

/**
 * Fit section `sectionId` to its members. Call inside a transaction. An empty group keeps its last bounds; so does a
 * locked one. Writes only the keys that change (left, top, width, height, scaleX/scaleY to 1). Returns true when it
 * wrote. @internal
 */
export function fitSectionInPlace(doc: Y.Doc, sectionId: string, index: Map<string, string[]>): boolean {
  const s = doc.getMap<YM>("sections").get(sectionId);
  if (!(s instanceof Y.Map) || s.get("locked") === true) return false;
  const e = groupExtent(doc, sectionId, index);
  if (!e) return false;
  const box = { ...fitBox(e), scaleX: 1, scaleY: 1 };
  let wrote = false;
  for (const [k, v] of Object.entries(box)) {
    if (s.get(k) !== v) {
      s.set(k, v);
      wrote = true;
    }
  }
  return wrote;
}

/** Refit each section in `sectionIds` that has autoFitEnabled true. Call inside a transaction. @internal */
export function refitAutoInPlace(doc: Y.Doc, sectionIds: Iterable<string>, index: Map<string, string[]> = parentIndex(doc)): string[] {
  const out: string[] = [];
  for (const sid of new Set(sectionIds)) {
    const s = doc.getMap<YM>("sections").get(sid);
    if (s instanceof Y.Map && s.get("autoFitEnabled") === true && fitSectionInPlace(doc, sid, index)) out.push(sid);
  }
  return out;
}

/**
 * One rule for every path (review W6): a node inside a locked frame or a locked group is not edited. A frame layer
 * looks at its frame; a card, frame or part looks at its group (and a part at its item's group). Null when none is
 * locked.
 */
export function containerLockProblem(doc: Y.Doc, pid: unknown): string | null {
  for (let i = 0; i < 3 && typeof pid === "string"; i++) {
    const s = doc.getMap("sections").get(pid);
    if (s instanceof Y.Map) return s.get("locked") === true ? `its group ${pid} is locked` : null;
    const a = doc.getMap("artboards").get(pid);
    if (!(a instanceof Y.Map)) return null;
    if (a.get("locked") === true) return `its ${a.get("type") === "frame" ? "frame" : "item"} ${pid} is locked`;
    pid = a.get("parentId");
  }
  return null;
}

/** The group (section id) that holds node `id`, through its frame or item: null when it is in none. @internal */
export function groupAbove(doc: Y.Doc, id: string): string | null {
  let pid: unknown = doc.getMap<YM>("artboards").get(id)?.get("parentId");
  for (let i = 0; i < 3 && typeof pid === "string"; i++) {
    if (doc.getMap("sections").has(pid)) return pid;
    pid = doc.getMap<YM>("artboards").get(pid)?.get("parentId");
  }
  return null;
}

/**
 * Refit the auto-fit groups that hold any of `ids` (review W1): after a move, resize, delete, explode or frame
 * change of a member made by any path, not only the canvas gesture. Call inside a transaction. @internal
 */
export function refitGroupsOf(doc: Y.Doc, ids: Iterable<string>, extra: Iterable<string> = []): void {
  const sids = new Set(extra);
  for (const id of ids) {
    const g = groupAbove(doc, id);
    if (g) sids.add(g);
  }
  if (sids.size) refitAutoInPlace(doc, sids);
}
