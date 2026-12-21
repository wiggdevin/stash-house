import { generateKeyBetween } from "fractional-indexing";
import * as Y from "yjs";
import { layerBindingProblem, layerMediaOptions, type LayerSourceItem } from "./maker-ops.ts";
import { isSitePageView } from "./ops.ts";
import { arts, deletedGroup, secs } from "./group-bounds.ts";
import {
  CANVAS_CARD_NODE_TYPE, CANVAS_SPEC, CanvasCardNodeSchema, CanvasItemNodeSchema,
  CanvasSectionSchema, FRAME_CHILDREN_MAX, LIVE_PANEL_NODE_TYPE, LivePanelNodeSchema,
  MAKER_NODE_SCHEMAS, PartSnapshotSchema, PlacedBoundsSchema, cardRows, encodeMediaPath,
  isCardRowKey, isMakerNodeType, isNativeNodeType, type CanvasItemNode,
} from "@stash/schema";

const LIVE_PANEL_IMMUTABLE_KEYS = ["type", "libraryId", "version", "source", "targetIds"] as const;
function jsonValueProblem(v: unknown, path: string): string | null {
  if (v === null || v === undefined || typeof v === "string" || typeof v === "boolean") return null;
  if (typeof v === "number") return Number.isFinite(v) ? null : `${path} must be a finite number`;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) { const p = jsonValueProblem(v[i], `${path}[${i}]`); if (p) return p; }
    return null;
  }
  if (typeof v === "object") {
    if (Object.hasOwn(v, "__proto__")) return `${path}.__proto__ unknown key`;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) { const p = jsonValueProblem(val, `${path}.${k}`); if (p) return p; }
    return null;
  }
  return `${path} is not JSON`;
}
const validOrderKey = (k: string): boolean => { try { generateKeyBetween(k, null); return true; } catch { return false; } };
const ymap = (doc: Y.Doc, map: "artboards" | "sections", id: string): Y.Map<unknown> | undefined => {
  const v = doc.getMap(map).get(id);
  return v instanceof Y.Map ? v : undefined;
};
export function entityProblem(map: "artboards" | "sections", id: string, value: unknown): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return `${map}/${id}: not an object`;
  if ((value as { id?: unknown }).id !== id) return `${map}/${id}: id does not match its key`;
  const t = (value as { type?: unknown }).type;
  const strictBounds = (schema: { safeParse(v: unknown): any }) => { const a = schema.safeParse(value); return a.success ? PlacedBoundsSchema.safeParse(value) : a; };
  const r = map === "sections" ? CanvasSectionSchema.and(PlacedBoundsSchema).safeParse(value)
    : t === "item" ? CanvasItemNodeSchema.and(PlacedBoundsSchema).safeParse(value)
    : isMakerNodeType(t) ? MAKER_NODE_SCHEMAS[t as keyof typeof MAKER_NODE_SCHEMAS].and(PlacedBoundsSchema).safeParse(value)
    : t === LIVE_PANEL_NODE_TYPE ? strictBounds(LivePanelNodeSchema)
    : t === CANVAS_CARD_NODE_TYPE ? strictBounds(CanvasCardNodeSchema)
    : { success: false as const, error: { issues: [{ path: ["type"], message: "unknown node type" }] } };
  if (!r.success) { const issue = r.error.issues[0]; return `${map}/${id}: ${issue?.path.join(".") || "(root)"} ${issue?.message ?? "invalid"}`; }
  const v = value as { type?: unknown; orderIndex?: unknown };
  if (map === "artboards" && (isMakerNodeType(v.type) || v.type === LIVE_PANEL_NODE_TYPE || v.type === CANVAS_CARD_NODE_TYPE) && typeof v.orderIndex === "string" && !validOrderKey(v.orderIndex))
    return `${map}/${id}: orderIndex is not a valid ordering key`;
  if (map === "artboards" && v.type === CANVAS_CARD_NODE_TYPE)
    for (const row of cardRows(value as Record<string, unknown>)) if (!validOrderKey(row.order)) return `${map}/${id}: row_${row.id}.order is not a valid ordering key`;
  return null;
}
/**
 * What a binding reads of the item it names: a text node's font only the item's kind; an item node its kind, and its
 * cover's media when the node shows a cover; a layer the item's id and kind and the media of its part.
 */
export type ItemUse = { binding: "font" } | { binding: "item"; cover: boolean } | { binding: "layer"; part: string | null };
/**
 * The part of `item` that `use` reads, in a form two reads can compare: two reads that give the same view check the same
 * way for that binding (a sync server compares a check's read with a later one; review of e44987f). Without a use, all
 * of the item.
 */
export function itemUseView(item: LayerSourceItem | null, use?: ItemUse): string {
  if (!item || !use) return JSON.stringify(item ?? null);
  if (use.binding === "font") return JSON.stringify(["font", item.kind]);
  if (use.binding === "item") return JSON.stringify(["item", item.kind, use.cover ? item.cover?.media ?? null : null]);
  return JSON.stringify(["layer", item.id, item.kind, layerMediaOptions(item, use.part)]);
}
export interface UpdateCheckOptions {
  /** The item a binding names, and what the binding reads of it (ItemUse). */
  resolveItem?: (itemId: string, use: ItemUse) => LayerSourceItem | null;
  onItemReadError?: (error: unknown) => never;
  allowMissingGeneratedItem?: (itemId: string) => boolean;
  subdocExists?: (guid: string) => boolean;
  mediaPathPrefix?: string;
}
/**
 * The node fields that name a library item the gate resolves (updateProblem): `itemId` (an item node or a frame layer
 * shows the item) and `fontItemId` (a text node sets its type in the font item). Code that must find every node bound
 * to an item, such as agent undo's put-back, reads this list, so a field the gate starts checking is protected there too.
 */
export const NODE_ITEM_BINDINGS = ["itemId", "fontItemId"] as const;
export type NodeItemBinding = (typeof NODE_ITEM_BINDINGS)[number];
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
          if (e.target === m) for (const k of (e as Y.YMapEvent<unknown>).keysChanged) { if (m.has(k)) touched.push({ map, id: k }); else deleted.add(k); }
          else if (typeof e.path[0] === "string") touched.push({ map, id: e.path[0] });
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
        if (card && isCardRowKey(k)) { if (!(v instanceof Y.Map)) return `${key}: ${k} is not a shared map`; if (v.has("__proto__")) return `${key}: ${k}.__proto__ unknown key`; }
        else if (v instanceof Y.AbstractType) return `${key}: ${k} is a nested shared type`;
      }
      const json = entry.toJSON();
      const propsProblem = t.map === "artboards" && json.type === LIVE_PANEL_NODE_TYPE && json.props !== undefined
        ? jsonValueProblem(json.props, `${key}: props`)
        : null;
      const problem = propsProblem ?? entityProblem(t.map, t.id, json)
        ?? (t.map === "artboards"
          ? parentProblem(scratch, t.id, json) ?? bindingProblem(doc, opts, t.id, json) ?? viewProblem(scratch, t.id, json) ?? snapshotProblem(doc, t.id, json) ?? partProblem(doc, scratch, t.id, json)
          : sectionProblem(doc, t.id, json))
        ?? orderProblem(doc, t.map, t.id, json);
      if (problem) return problem;
      const prior = t.map === "artboards" ? ymap(doc, "artboards", t.id) : undefined;
      if (prior?.get("type") === LIVE_PANEL_NODE_TYPE) {
        const was = prior.toJSON();
        // Keep panel identity/source/targets immutable while allowing widget title, artifactId, props, and state mutations.
        for (const k of LIVE_PANEL_IMMUTABLE_KEYS)
          if (JSON.stringify(was[k]) !== JSON.stringify(json[k])) return `${key}: ${k} of a pinned panel cannot change`;
      }
    }
    const grown = new Set<string>(), brokenParents = new Set<string>(deleted);
    for (const key of seen) {
      if (!key.startsWith("artboards/")) continue;
      const id = key.slice(10), now = ymap(scratch, "artboards", id), was = ymap(doc, "artboards", id);
      if (now && isNativeNodeType(now.get("type")) && typeof now.get("parentId") === "string") grown.add(now.get("parentId") as string);
      if (was && now && was.get("type") === "frame" && now.get("type") !== "frame") brokenParents.add(id);
    }
    if (grown.size) {
      const countIn = (d: Y.Doc) => {
        const n = new Map<string, number>();
        for (const [, e] of arts(d)) if (e instanceof Y.Map && isNativeNodeType(e.get("type"))) n.set(e.get("parentId") as string, (n.get(e.get("parentId") as string) ?? 0) + 1);
        return n;
      };
      const after = countIn(scratch), before = countIn(doc);
      for (const fid of grown) { const a = after.get(fid) ?? 0; if (a > FRAME_CHILDREN_MAX && a > (before.get(fid) ?? 0)) return `artboards/${fid}: a frame holds at most ${FRAME_CHILDREN_MAX} nodes`; }
    }
    if (brokenParents.size) for (const [id, entry] of arts(scratch)) {
      if (seen.has(`artboards/${id}`) || !(entry instanceof Y.Map)) continue;
      const pid = entry.get("parentId");
      if (typeof pid === "string" && brokenParents.has(pid)) { const p = parentProblem(scratch, id, entry.toJSON()); if (p) return p; }
    }
    return null;
  } finally { scratch.destroy(); }
}
function orderProblem(before: Y.Doc, map: "artboards" | "sections", id: string, value: Record<string, unknown>): string | null {
  if ((map === "artboards" && value.type !== "item") || typeof value.orderIndex !== "string") return null;
  if (ymap(before, map, id)?.get("orderIndex") === value.orderIndex) return null;
  return validOrderKey(value.orderIndex) ? null : `${map}/${id}: orderIndex is not a valid ordering key`;
}
const groupRef = (doc: Y.Doc, pid: unknown): boolean => (typeof pid === "string" && secs(doc).has(pid)) || deletedGroup(doc, pid);
const SECTION_PARENT_LABEL: Record<string, string> = { frame: "a frame", [LIVE_PANEL_NODE_TYPE]: "a live panel", [CANVAS_CARD_NODE_TYPE]: "a card" };
function parentProblem(doc: Y.Doc, id: string, v: Record<string, unknown>): string | null {
  const parentType = (pid: unknown) => (typeof pid === "string" ? ymap(doc, "artboards", pid)?.get("type") : undefined);
  if (isNativeNodeType(v.type)) {
    if (parentType(v.parentId) !== "frame") return `artboards/${id}: parentId must be a frame`;
    if (isSitePageView(ymap(doc, "artboards", v.parentId as string)!.toJSON())) return `artboards/${id}: parent ${String(v.parentId)} is a page view; it takes no layers`;
  }
  const secLabel = typeof v.type === "string" ? SECTION_PARENT_LABEL[v.type] : undefined;
  if (secLabel && v.parentId != null && !groupRef(doc, v.parentId)) return `artboards/${id}: ${secLabel}'s parent must be a section`;
  if (v.type === "item" && v.parentId != null && !groupRef(doc, v.parentId) && parentType(v.parentId) !== "item")
    return `artboards/${id}: an item's parent must be a section or an item`;
  return null;
}
function viewProblem(doc: Y.Doc, id: string, v: Record<string, unknown>): string | null {
  if (v.type !== "frame" || v.sitePage === undefined) return null;
  if (v.makeType !== "site") return `artboards/${id}: sitePage is allowed only on a site frame`;
  for (const [, e] of arts(doc)) if (e instanceof Y.Map && isNativeNodeType(e.get("type")) && e.get("parentId") === id) return `artboards/${id}: a page view takes no layers`;
  return null;
}
function snapshotProblem(before: Y.Doc, id: string, v: Record<string, unknown>): string | null {
  if (v.type !== "item" || v.embedded == null) return null;
  const prior = ymap(before, "artboards", id);
  if (prior && JSON.stringify(prior.get("embedded") ?? null) === JSON.stringify(v.embedded)) return null;
  return PartSnapshotSchema.safeParse(v.embedded).success ? null : `artboards/${id}: embedded is not a valid part snapshot`;
}
function sectionProblem(before: Y.Doc, id: string, v: Record<string, unknown>): string | null {
  return v.parentId == null || ymap(before, "sections", id)?.get("parentId") === v.parentId ? null : `sections/${id}: a group cannot have a parent`;
}
function partProblem(before: Y.Doc, after: Y.Doc, id: string, v: Record<string, unknown>): string | null {
  if (v.type !== "item") return null;
  const prior = ymap(before, "artboards", id), was = prior ? { itemId: prior.get("itemId"), parentId: prior.get("parentId") } : null;
  const parentItem = (d: Y.Doc, pid: unknown) => { const m = typeof pid === "string" ? ymap(d, "artboards", pid) : undefined; return m?.get("type") === "item" ? m.get("itemId") : undefined; };
  if (v.part != null && !v.detachedFrom && typeof v.parentId === "string") {
    const now = parentItem(after, v.parentId);
    if (now !== undefined && now !== v.itemId && !(was && was.itemId === v.itemId && was.parentId === v.parentId && parentItem(before, v.parentId) === now))
      return `artboards/${id}: an attached part must show its item's library item`;
    return null;
  }
  if (v.part == null && was && was.itemId !== v.itemId) for (const [cid, c] of arts(after))
    if (c instanceof Y.Map && c.get("parentId") === id && c.get("type") === "item" && c.get("part") != null && !c.get("detachedFrom") && c.get("itemId") !== v.itemId)
      return `artboards/${id}: its attached part ${cid} shows another library item; collapse it first`;
  return null;
}
function isSnapshotCopy(before: Y.Doc, node: CanvasItemNode): boolean {
  const { part } = node;
  if (!node.detachedFrom || node.subdocGuid != null || node.cache.cover != null || (part !== "palette" && part !== "prompt") || !CANVAS_SPEC[node.itemKind].detachable.includes(part)) return false;
  const snap = PartSnapshotSchema.safeParse(node.embedded);
  if (!snap.success || !Object.hasOwn(snap.data, part)) return false;
  for (const s of arts(before).values()) if (s instanceof Y.Map && s.get("type") === "item" && s.get("itemId") === node.itemId && s.get("itemKind") === node.itemKind && s.get("part") === part) return true;
  return false;
}
function bindingProblem(before: Y.Doc, opts: UpdateCheckOptions, id: string, v: Record<string, unknown>): string | null {
  const prior = ymap(before, "artboards", id), old = prior ? (prior.toJSON() as Record<string, unknown>) : {};
  if (opts.subdocExists && v.subdocGuid != null && old.subdocGuid !== v.subdocGuid && (typeof v.subdocGuid !== "string" || !opts.subdocExists(v.subdocGuid)))
    return `artboards/${id}: subdocument not registered`;
  if (!opts.resolveItem) return null;
  try {
    if (typeof v.fontItemId === "string" && v.fontItemId !== old.fontItemId && opts.resolveItem(v.fontItemId, { binding: "font" })?.kind !== "font-family")
      return `artboards/${id}: font item not found`;
    if (v.type === "item") {
      const cover = (v.cache as { cover?: unknown })?.cover, oldCover = (old.cache as { cover?: unknown })?.cover;
      const snapChanged = old.detachedFrom !== v.detachedFrom || (old.detachedFrom && (old.subdocGuid !== v.subdocGuid || JSON.stringify(old.embedded) !== JSON.stringify(v.embedded)));
      if (old.type !== "item" || old.itemId !== v.itemId || old.itemKind !== v.itemKind || old.part !== v.part || oldCover !== cover || snapChanged) {
        const item = opts.resolveItem(String(v.itemId), { binding: "item", cover: cover != null });
        if (!item && prior === undefined && isSnapshotCopy(before, v as CanvasItemNode)) return null;
        if (!item && v.itemKind === "image" && v.part == null && cover == null && opts.allowMissingGeneratedItem?.(String(v.itemId))) return null;
        if (!item || item.kind !== v.itemKind) return `artboards/${id}: item not found or wrong kind`;
        if (cover != null) {
          const ref = item.cover?.media, expected = ref?.root === "remote" ? ref.url : ref ? `${opts.mediaPathPrefix ?? ""}/media/${ref.root}/${encodeMediaPath(ref.path)}` : null;
          if (cover !== expected) return `artboards/${id}: cover does not belong to item`;
        }
      }
      return null;
    }
    if (v.type !== "layer" || (prior?.get("type") === "layer" && bindingKey(old) === bindingKey(v))) return null;
    const part = (v.part as string | null) ?? null;
    const problem = layerBindingProblem({ itemId: String(v.itemId), itemKind: v.itemKind as never, part, media: v.media as never, mediaKind: v.mediaKind as never }, opts.resolveItem(String(v.itemId), { binding: "layer", part }));
    return problem ? `artboards/${id}: ${problem}` : null;
  } catch (error) {
    opts.onItemReadError?.(error);
    return `artboards/${id}: ${v.type === "layer" ? "the item behind this layer" : "item reference"} could not be read`;
  }
}
