import { generateKeyBetween } from "fractional-indexing";
import * as Y from "yjs";
import { layerBindingProblem, type LayerSourceItem } from "./maker-ops.ts";
import { isSitePageView } from "./ops.ts";
import { deletedGroup } from "./group-bounds.ts";
import {
  CANVAS_CARD_NODE_TYPE, CANVAS_SPEC, CanvasCardNodeSchema, CanvasItemNodeSchema,
  CanvasSectionSchema, FRAME_CHILDREN_MAX, LIVE_PANEL_NODE_TYPE, LivePanelNodeSchema,
  MAKER_NODE_SCHEMAS, PartSnapshotSchema, PlacedBoundsSchema, cardRows, encodeMediaPath,
  isCardRowKey, isMakerNodeType, isNativeNodeType, type CanvasItemNode,
} from "@stash/schema";

const validOrderKey = (k: string): boolean => {
  try { generateKeyBetween(k, null); return true; } catch { return false; }
};
export function entityProblem(map: "artboards" | "sections", id: string, value: unknown): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return `${map}/${id}: not an object`;
  if ((value as { id?: unknown }).id !== id) return `${map}/${id}: id does not match its key`;
  const t = (value as { type?: unknown }).type;
  const strictThenBounds = (schema: { safeParse(v: unknown): any }) => {
    const a = schema.safeParse(value);
    return a.success ? PlacedBoundsSchema.safeParse(value) : a;
  };
  const r = map === "sections"
    ? CanvasSectionSchema.and(PlacedBoundsSchema).safeParse(value)
    : t === "item" ? CanvasItemNodeSchema.and(PlacedBoundsSchema).safeParse(value)
    : isMakerNodeType(t) ? MAKER_NODE_SCHEMAS[t as keyof typeof MAKER_NODE_SCHEMAS].and(PlacedBoundsSchema).safeParse(value)
    : t === LIVE_PANEL_NODE_TYPE ? strictThenBounds(LivePanelNodeSchema)
    : t === CANVAS_CARD_NODE_TYPE ? strictThenBounds(CanvasCardNodeSchema)
    : { success: false as const, error: { issues: [{ path: ["type"], message: "unknown node type" }] } };
  if (!r.success) {
    const issue = r.error.issues[0];
    return `${map}/${id}: ${issue?.path.join(".") || "(root)"} ${issue?.message ?? "invalid"}`;
  }
  const v = value as { type?: unknown; orderIndex?: unknown };
  if (map === "artboards" && (isMakerNodeType(v.type) || v.type === LIVE_PANEL_NODE_TYPE || v.type === CANVAS_CARD_NODE_TYPE) && typeof v.orderIndex === "string" && !validOrderKey(v.orderIndex)) {
    return `${map}/${id}: orderIndex is not a valid ordering key`;
  }
  if (map === "artboards" && v.type === CANVAS_CARD_NODE_TYPE) {
    for (const row of cardRows(value as Record<string, unknown>)) {
      if (!validOrderKey(row.order)) return `${map}/${id}: row_${row.id}.order is not a valid ordering key`;
    }
  }
  return null;
}
export interface UpdateCheckOptions {
  resolveItem?: (itemId: string) => LayerSourceItem | null;
  onItemReadError?: (error: unknown) => never;
  allowMissingGeneratedItem?: (itemId: string) => boolean;
  subdocExists?: (guid: string) => boolean;
  mediaPathPrefix?: string;
}
export const bindingKey = (v: Record<string, unknown>) => JSON.stringify([v.itemId, v.itemKind, v.part ?? null, v.media, v.mediaKind]);
export function updateProblem(doc: Y.Doc, update: Uint8Array, opts: UpdateCheckOptions = {}): string | null {
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
    const touched: { map: "artboards" | "sections"; id: string }[] = [], deleted = new Set<string>();
    for (const map of ["artboards", "sections"] as const) {
      const m = scratch.getMap(map);
      m.observeDeep((events) => {
        for (const e of events) {
          if (e.target === m) {
            for (const k of (e as Y.YMapEvent<unknown>).keysChanged) { if (m.has(k)) touched.push({ map, id: k }); else deleted.add(k); }
          } else if (typeof e.path[0] === "string") touched.push({ map, id: e.path[0] });
        }
      });
    }
    try { Y.applyUpdate(scratch, update); } catch { return "update does not decode"; }
    const seen = new Set<string>();
    for (const t of touched) {
      const key = `${t.map}/${t.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = scratch.getMap(t.map).get(t.id);
      if (entry === undefined) continue;
      if (!(entry instanceof Y.Map)) return `${key}: not a Y.Map`;
      if (entry.has("__proto__")) return `${key}: __proto__ unknown key`;
      const card = t.map === "artboards" && entry.get("type") === CANVAS_CARD_NODE_TYPE;
      for (const [k, v] of entry) {
        if (card && isCardRowKey(k)) {
          if (!(v instanceof Y.Map)) return `${key}: ${k} is not a shared map`;
          if (v.has("__proto__")) return `${key}: ${k}.__proto__ unknown key`;
        } else if (v instanceof Y.AbstractType) return `${key}: ${k} is a nested shared type`;
      }
      const json = entry.toJSON();
      const problem = entityProblem(t.map, t.id, json) ?? parentProblem(scratch, t.map, t.id, json) ?? bindingProblem(doc, opts, t.map, t.id, json)
        ?? viewProblem(scratch, t.map, t.id, json) ?? snapshotProblem(doc, t.map, t.id, json) ?? sectionProblem(doc, t.map, t.id, json)
        ?? partProblem(doc, scratch, t.map, t.id, json) ?? orderProblem(doc, t.map, t.id, json);
      if (problem) return problem;
      const prior = t.map === "artboards" ? doc.getMap("artboards").get(t.id) : undefined;
      if (prior instanceof Y.Map && prior.get("type") === LIVE_PANEL_NODE_TYPE) {
        const was = prior.toJSON();
        for (const k of ["type", "libraryId", "version", "source", "targetIds"] as const) {
          if (JSON.stringify(was[k]) !== JSON.stringify(json[k])) return `${key}: ${k} of a pinned panel cannot change`;
        }
      }
    }
    const grown = new Set<string>(), brokenParents = new Set<string>(deleted);
    for (const key of seen) {
      if (!key.startsWith("artboards/")) continue;
      const id = key.slice("artboards/".length), now = scratch.getMap("artboards").get(id), was = doc.getMap("artboards").get(id);
      if (now instanceof Y.Map && isNativeNodeType(now.get("type")) && typeof now.get("parentId") === "string") grown.add(now.get("parentId") as string);
      if (was instanceof Y.Map && now instanceof Y.Map && was.get("type") === "frame" && now.get("type") !== "frame") brokenParents.add(id);
    }
    if (grown.size) {
      const countIn = (d: Y.Doc) => {
        const n = new Map<string, number>();
        for (const [, e] of d.getMap("artboards")) if (e instanceof Y.Map && isNativeNodeType(e.get("type"))) n.set(e.get("parentId") as string, (n.get(e.get("parentId") as string) ?? 0) + 1);
        return n;
      };
      const after = countIn(scratch), before = countIn(doc);
      for (const fid of grown) {
        const a = after.get(fid) ?? 0;
        if (a > FRAME_CHILDREN_MAX && a > (before.get(fid) ?? 0)) return `artboards/${fid}: a frame holds at most ${FRAME_CHILDREN_MAX} nodes`;
      }
    }
    if (brokenParents.size) {
      for (const [id, entry] of scratch.getMap("artboards")) {
        if (seen.has(`artboards/${id}`) || !(entry instanceof Y.Map)) continue;
        const pid = entry.get("parentId");
        if (typeof pid === "string" && brokenParents.has(pid)) {
          const problem = parentProblem(scratch, "artboards", id, entry.toJSON());
          if (problem) return problem;
        }
      }
    }
    return null;
  } finally {
    scratch.destroy();
  }
}
function orderProblem(before: Y.Doc, map: "artboards" | "sections", id: string, value: unknown): string | null {
  const v = value as { type?: unknown; orderIndex?: unknown };
  if ((map === "artboards" && v.type !== "item") || typeof v.orderIndex !== "string") return null;
  const prior = before.getMap(map).get(id);
  if (prior instanceof Y.Map && prior.get("orderIndex") === v.orderIndex) return null;
  return validOrderKey(v.orderIndex) ? null : `${map}/${id}: orderIndex is not a valid ordering key`;
}
const groupRef = (doc: Y.Doc, pid: unknown): boolean => (typeof pid === "string" && doc.getMap("sections").has(pid)) || deletedGroup(doc, pid);
const SECTION_PARENT_LABEL: Record<string, string> = {
  frame: "a frame", [LIVE_PANEL_NODE_TYPE]: "a live panel", [CANVAS_CARD_NODE_TYPE]: "a card",
};
function parentProblem(doc: Y.Doc, map: "artboards" | "sections", id: string, value: unknown): string | null {
  if (map !== "artboards") return null;
  const v = value as { type?: unknown; parentId?: unknown };
  const parentOf = (pid: unknown) => {
    const p = typeof pid === "string" ? doc.getMap("artboards").get(pid) : undefined;
    return p instanceof Y.Map ? p.get("type") : undefined;
  };
  if (isNativeNodeType(v.type)) {
    if (parentOf(v.parentId) !== "frame") return `${map}/${id}: parentId must be a frame`;
    if (isSitePageView((doc.getMap("artboards").get(v.parentId as string) as Y.Map<unknown>).toJSON())) {
      return `${map}/${id}: parent ${String(v.parentId)} is a page view; it takes no layers`;
    }
  }
  const secLabel = typeof v.type === "string" ? SECTION_PARENT_LABEL[v.type] : undefined;
  if (secLabel && v.parentId != null && !groupRef(doc, v.parentId)) return `${map}/${id}: ${secLabel}'s parent must be a section`;
  if (v.type === "item" && v.parentId != null && !groupRef(doc, v.parentId) && parentOf(v.parentId) !== "item") {
    return `${map}/${id}: an item's parent must be a section or an item`;
  }
  return null;
}
function viewProblem(doc: Y.Doc, map: "artboards" | "sections", id: string, value: unknown): string | null {
  const v = value as { type?: unknown; makeType?: unknown; sitePage?: unknown };
  if (map !== "artboards" || v.type !== "frame" || v.sitePage === undefined) return null;
  if (v.makeType !== "site") return `${map}/${id}: sitePage is allowed only on a site frame`;
  for (const [, e] of doc.getMap("artboards")) {
    if (e instanceof Y.Map && isNativeNodeType(e.get("type")) && e.get("parentId") === id) return `${map}/${id}: a page view takes no layers`;
  }
  return null;
}
function snapshotProblem(before: Y.Doc, map: "artboards" | "sections", id: string, value: unknown): string | null {
  const v = value as { type?: unknown; embedded?: unknown };
  if (map !== "artboards" || v.type !== "item" || v.embedded == null) return null;
  const prior = before.getMap("artboards").get(id);
  if (prior instanceof Y.Map && JSON.stringify(prior.get("embedded") ?? null) === JSON.stringify(v.embedded)) return null;
  return PartSnapshotSchema.safeParse(v.embedded).success ? null : `${map}/${id}: embedded is not a valid part snapshot`;
}
function sectionProblem(before: Y.Doc, map: "artboards" | "sections", id: string, value: unknown): string | null {
  if (map !== "sections") return null;
  const v = value as { parentId?: unknown };
  if (v.parentId == null) return null;
  const prior = before.getMap("sections").get(id);
  return prior instanceof Y.Map && prior.get("parentId") === v.parentId ? null : `${map}/${id}: a group cannot have a parent`;
}
function partProblem(before: Y.Doc, after: Y.Doc, map: "artboards" | "sections", id: string, value: unknown): string | null {
  const v = value as { type?: unknown; part?: unknown; parentId?: unknown; itemId?: unknown; detachedFrom?: unknown };
  if (map !== "artboards" || v.type !== "item") return null;
  const prior = before.getMap("artboards").get(id);
  const was = prior instanceof Y.Map ? { itemId: prior.get("itemId"), parentId: prior.get("parentId") } : null;
  const parentItem = (d: Y.Doc, pid: unknown) => {
    const m = typeof pid === "string" ? d.getMap("artboards").get(pid) : undefined;
    return m instanceof Y.Map && m.get("type") === "item" ? m.get("itemId") : undefined;
  };
  if (v.part != null && !v.detachedFrom && typeof v.parentId === "string") {
    const now = parentItem(after, v.parentId);
    if (now !== undefined && now !== v.itemId && !(was && was.itemId === v.itemId && was.parentId === v.parentId && parentItem(before, v.parentId) === now)) {
      return `${map}/${id}: an attached part must show its item's library item`;
    }
    return null;
  }
  if (v.part == null && was && was.itemId !== v.itemId) {
    for (const [cid, c] of after.getMap("artboards")) {
      if (c instanceof Y.Map && c.get("parentId") === id && c.get("type") === "item" && c.get("part") != null && !c.get("detachedFrom") && c.get("itemId") !== v.itemId) {
        return `${map}/${id}: its attached part ${cid} shows another library item; collapse it first`;
      }
    }
  }
  return null;
}
function isSnapshotCopy(before: Y.Doc, node: CanvasItemNode): boolean {
  const { part } = node;
  if (!node.detachedFrom || node.subdocGuid != null || node.cache.cover != null) return false;
  if ((part !== "palette" && part !== "prompt") || !CANVAS_SPEC[node.itemKind].detachable.includes(part)) return false;
  const snap = PartSnapshotSchema.safeParse(node.embedded);
  if (!snap.success || !Object.hasOwn(snap.data, part)) return false;
  for (const s of before.getMap("artboards").values()) {
    if (s instanceof Y.Map && s.get("type") === "item" && s.get("itemId") === node.itemId && s.get("itemKind") === node.itemKind && s.get("part") === part) return true;
  }
  return false;
}
function bindingProblem(before: Y.Doc, opts: UpdateCheckOptions, map: "artboards" | "sections", id: string, value: unknown): string | null {
  if (map !== "artboards") return null;
  const v = value as Record<string, unknown>, prior = before.getMap("artboards").get(id);
  const old = prior instanceof Y.Map ? (prior.toJSON() as Record<string, unknown>) : {};
  if (opts.subdocExists && v.subdocGuid != null && old.subdocGuid !== v.subdocGuid && (typeof v.subdocGuid !== "string" || !opts.subdocExists(v.subdocGuid))) {
    return `${map}/${id}: subdocument not registered`;
  }
  if (!opts.resolveItem) return null;
  try {
    if (typeof v.fontItemId === "string" && v.fontItemId !== old.fontItemId && opts.resolveItem(v.fontItemId)?.kind !== "font-family") {
      return `${map}/${id}: font item not found`;
    }
    if (v.type === "item") {
      const cover = (v.cache as { cover?: unknown })?.cover, oldCover = (old.cache as { cover?: unknown })?.cover;
      const snapChanged = old.detachedFrom !== v.detachedFrom || (old.detachedFrom && (old.subdocGuid !== v.subdocGuid || JSON.stringify(old.embedded) !== JSON.stringify(v.embedded)));
      if (old.type !== "item" || old.itemId !== v.itemId || old.itemKind !== v.itemKind || old.part !== v.part || oldCover !== cover || snapChanged) {
        const item = opts.resolveItem(String(v.itemId));
        if (!item && prior === undefined && isSnapshotCopy(before, v as CanvasItemNode)) return null;
        if (!item && v.itemKind === "image" && v.part == null && cover == null && opts.allowMissingGeneratedItem?.(String(v.itemId))) return null;
        if (!item || item.kind !== v.itemKind) return `${map}/${id}: item not found or wrong kind`;
        if (cover != null) {
          const ref = item.cover?.media;
          const expected = ref?.root === "remote" ? ref.url : ref ? `${opts.mediaPathPrefix ?? ""}/media/${ref.root}/${encodeMediaPath(ref.path)}` : null;
          if (cover !== expected) return `${map}/${id}: cover does not belong to item`;
        }
      }
      return null;
    }
    if (v.type !== "layer" || (prior instanceof Y.Map && prior.get("type") === "layer" && bindingKey(old) === bindingKey(v))) return null;
    const item = opts.resolveItem(String(v.itemId));
    const problem = layerBindingProblem({ itemId: String(v.itemId), itemKind: v.itemKind as never, part: (v.part as string | null) ?? null, media: v.media as never, mediaKind: v.mediaKind as never }, item);
    return problem ? `${map}/${id}: ${problem}` : null;
  } catch (error) {
    opts.onItemReadError?.(error);
    return `${map}/${id}: ${v.type === "layer" ? "the item behind this layer" : "item reference"} could not be read`;
  }
}
