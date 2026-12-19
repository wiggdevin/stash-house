import * as Y from "yjs";
import { WORLD_LIMIT, isNativeNodeType } from "@stash/schema";

type YM = Y.Map<unknown>;
export const GROUP_PAD = 40;
export interface Extent { x0: number; y0: number; x1: number; y1: number }
const arts = (doc: Y.Doc) => doc.getMap<YM>("artboards");
const secs = (doc: Y.Doc) => doc.getMap<YM>("sections");
const num = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
function extentOf(m: YM): Extent {
  const w = num(m.get("width")) * num(m.get("scaleX"), 1);
  const h = num(m.get("height")) * num(m.get("scaleY"), 1);
  const cx = num(m.get("left")), cy = num(m.get("top"));
  return { x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 };
}
const grow = (a: Extent | null, b: Extent): Extent =>
  a ? { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) } : { ...b };
export function deletedGroup(doc: Y.Doc, id: unknown): boolean {
  if (typeof id !== "string" || secs(doc).has(id)) return false;
  const item = (secs(doc) as unknown as { _map: Map<string, { deleted: boolean }> })._map.get(id);
  return item !== undefined && item.deleted;
}
export const liveGroupOf = (doc: Y.Doc, pid: unknown): string | null =>
  typeof pid === "string" && secs(doc).has(pid) ? pid : null;
export function parentIndex(doc: Y.Doc): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [id, m] of arts(doc)) {
    const pid = m instanceof Y.Map ? m.get("parentId") : undefined;
    if (typeof pid !== "string") continue;
    const list = out.get(pid);
    if (list) list.push(id);
    else out.set(pid, [id]);
  }
  return out;
}
export const groupMemberIds = (doc: Y.Doc, sectionId: string, index = parentIndex(doc)): string[] =>
  [...(index.get(sectionId) ?? [])];
export function groupExtent(doc: Y.Doc, sectionId: string, index: Map<string, string[]>): Extent | null {
  let e: Extent | null = null;
  for (const id of index.get(sectionId) ?? []) {
    const m = arts(doc).get(id);
    if (!(m instanceof Y.Map)) continue;
    e = grow(e, extentOf(m));
    const t = m.get("type");
    for (const c of index.get(id) ?? []) {
      const cm = arts(doc).get(c);
      if (!(cm instanceof Y.Map)) continue;
      if ((t === "item" && cm.get("type") === "item" && !cm.get("detachedFrom")) || (t === "frame" && isNativeNodeType(cm.get("type")))) {
        e = grow(e, extentOf(cm));
      }
    }
  }
  return e;
}
export function fitBox(e: Extent): { left: number; top: number; width: number; height: number } {
  const x0 = e.x0 - GROUP_PAD, x1 = e.x1 + GROUP_PAD, y0 = e.y0 - GROUP_PAD, y1 = e.y1 + GROUP_PAD;
  const clamp = (v: number) => Math.min(WORLD_LIMIT, Math.max(-WORLD_LIMIT, v));
  return {
    left: clamp((x0 + x1) / 2),
    top: clamp((y0 + y1) / 2),
    width: Math.min(WORLD_LIMIT, Math.max(1, x1 - x0)),
    height: Math.min(WORLD_LIMIT, Math.max(1, y1 - y0)),
  };
}
export function fitSectionInPlace(doc: Y.Doc, sectionId: string, index: Map<string, string[]>): boolean {
  const s = secs(doc).get(sectionId);
  if (!(s instanceof Y.Map) || s.get("locked") === true) return false;
  const e = groupExtent(doc, sectionId, index);
  if (!e) return false;
  let wrote = false;
  for (const [k, v] of Object.entries({ ...fitBox(e), scaleX: 1, scaleY: 1 })) {
    if (s.get(k) !== v) { s.set(k, v); wrote = true; }
  }
  return wrote;
}
export function refitAutoInPlace(doc: Y.Doc, sectionIds: Iterable<string>, index = parentIndex(doc)): string[] {
  const out: string[] = [];
  for (const sid of new Set(sectionIds)) {
    const s = secs(doc).get(sid);
    if (s instanceof Y.Map && s.get("autoFitEnabled") === true && fitSectionInPlace(doc, sid, index)) out.push(sid);
  }
  return out;
}
export function containerLockProblem(doc: Y.Doc, pid: unknown): string | null {
  for (let i = 0; i < 3 && typeof pid === "string"; i++) {
    const s = secs(doc).get(pid);
    if (s instanceof Y.Map) return s.get("locked") === true ? `its group ${pid} is locked` : null;
    const a = arts(doc).get(pid);
    if (!(a instanceof Y.Map)) return null;
    if (a.get("locked") === true) return `its ${a.get("type") === "frame" ? "frame" : "item"} ${pid} is locked`;
    pid = a.get("parentId");
  }
  return null;
}
export function groupAbove(doc: Y.Doc, id: string): string | null {
  let pid: unknown = arts(doc).get(id)?.get("parentId");
  for (let i = 0; i < 3 && typeof pid === "string"; i++) {
    if (secs(doc).has(pid)) return pid;
    pid = arts(doc).get(pid)?.get("parentId");
  }
  return null;
}
export function refitGroupsOf(doc: Y.Doc, ids: Iterable<string>, extra: Iterable<string> = []): void {
  const sids = new Set(extra);
  for (const id of ids) { const g = groupAbove(doc, id); if (g) sids.add(g); }
  if (sids.size) refitAutoInPlace(doc, sids);
}
