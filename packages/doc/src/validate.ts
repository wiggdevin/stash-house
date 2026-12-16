/**
 * Entity checks for state that arrives from a peer (audit 2026-12-08, REVIEW.md #2). The sync server applies each
 * incoming update to a scratch copy first and refuses the update when an entity it touched no longer parses, so
 * one bad peer cannot break the canvas for everyone.
 * Wave 3 keys (shot keys, `durationS`, `fps`, `device`, a layer's `anim` and `linkTo`) are checked by shape only, through
 * the node schemas: a `linkTo` is any node-id string, never resolved here, so deleting a screen that another layer links
 * to is never refused. The ops in maker-ops.ts check the target when a link is set.
 */
import { generateKeyBetween } from "fractional-indexing";
import * as Y from "yjs";
import { layerBindingProblem, type LayerSourceItem } from "./maker-ops.ts";
import { isSitePageView } from "./ops.ts";
import { deletedGroup } from "./group-bounds.ts";
import {
  CANVAS_SPEC,
  CanvasItemNodeSchema,
  type CanvasItemNode,
  PartSnapshotSchema,
  encodeMediaPath,
  CanvasSectionSchema,
  FRAME_CHILDREN_MAX,
  CANVAS_CARD_NODE_TYPE,
  CanvasCardNodeSchema,
  LIVE_PANEL_NODE_TYPE,
  LivePanelNodeSchema,
  cardRows,
  isCardRowKey,
  MAKER_NODE_SCHEMAS,
  PlacedBoundsSchema,
  isMakerNodeType,
  isNativeNodeType,
} from "@stash/schema";

/** Why an `artboards` or `sections` entry is invalid, or null when it parses. `value` is the entry's JSON. */
export function entityProblem(map: "artboards" | "sections", id: string, value: unknown): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return `${map}/${id}: not an object`;
  if ((value as { id?: unknown }).id !== id) return `${map}/${id}: id does not match its key`;
  const r =
    map === "sections"
      ? CanvasSectionSchema.and(PlacedBoundsSchema).safeParse(value)
      : (value as { type?: unknown }).type === "item"
        ? CanvasItemNodeSchema.and(PlacedBoundsSchema).safeParse(value)
        : isMakerNodeType((value as { type?: unknown }).type)
          ? MAKER_NODE_SCHEMAS[(value as { type: keyof typeof MAKER_NODE_SCHEMAS }).type].and(PlacedBoundsSchema).safeParse(value)
          : (value as { type?: unknown }).type === LIVE_PANEL_NODE_TYPE
            ? // Two parses, not `.and()`: an intersection drops the strict schema's unknown-key refusal.
              ((a) => (a.success ? PlacedBoundsSchema.safeParse(value) : a))(LivePanelNodeSchema.safeParse(value))
            : (value as { type?: unknown }).type === CANVAS_CARD_NODE_TYPE
              ? ((a) => (a.success ? PlacedBoundsSchema.safeParse(value) : a))(CanvasCardNodeSchema.safeParse(value))
              : { success: false as const, error: { issues: [{ path: ["type"], message: "unknown node type" }] } };
  if (r.success) {
    // Editing makes the next key with generateKeyBetween, which throws on a malformed one (audit 2026-12-09 #65).
    const v = value as { type?: unknown; orderIndex?: unknown };
    if (map === "artboards" && (isMakerNodeType(v.type) || v.type === LIVE_PANEL_NODE_TYPE || v.type === CANVAS_CARD_NODE_TYPE) && typeof v.orderIndex === "string") {
      try {
        generateKeyBetween(v.orderIndex, null);
      } catch {
        return `${map}/${id}: orderIndex is not a valid ordering key`;
      }
    }
    // Adding a checklist row makes its order key the same way.
    if (map === "artboards" && v.type === CANVAS_CARD_NODE_TYPE) {
      for (const row of cardRows(value as Record<string, unknown>)) {
        try {
          generateKeyBetween(row.order, null);
        } catch {
          return `${map}/${id}: row_${row.id}.order is not a valid ordering key`;
        }
      }
    }
    return null;
  }
  const issue = r.error.issues[0];
  return `${map}/${id}: ${issue?.path.join(".") || "(root)"} ${issue?.message ?? "invalid"}`;
}

export interface UpdateCheckOptions {
  /**
   * Finds the library or user item behind a layer. With it, every layer an update adds or whose item, part or media it
   * changes must be bound to that item (layerBindingProblem; audit 2026-12-09 #77). A layer whose binding the update does
   * not touch is not looked up, so canvases saved before the binding existed keep loading and keep working. Without it
   * only the schema runs (safe media path). A lookup that throws refuses the update: fail closed.
   */
  resolveItem?: (itemId: string) => LayerSourceItem | null;
  /** Let the sync server abort and retry a failed read while local validation still fails closed. */
  onItemReadError?: (error: unknown) => never;
  /** A checked job may reserve exactly its own pending image id; never a media-bearing reference. */
  allowMissingGeneratedItem?: (itemId:string)=>boolean;
  subdocExists?: (guid: string) => boolean;
  mediaPathPrefix?: string;
}

/** A layer's item binding as one string: two equal keys bind the same item, part and media. */
export const bindingKey = (v: Record<string, unknown>) => JSON.stringify([v.itemId, v.itemKind, v.part ?? null, v.media, v.mediaKind]);

/**
 * Apply `update` to a scratch copy of `doc` and check every artboard and section entry it adds or changes.
 * Returns the first problem, or null when the update is safe to apply. `doc` itself is never changed.
 */
export function updateProblem(doc: Y.Doc, update: Uint8Array, opts: UpdateCheckOptions = {}): string | null {
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
    const touched: { map: "artboards" | "sections"; id: string }[] = [];
    const deleted = new Set<string>();
    const watch = (map: "artboards" | "sections") => {
      const root = scratch.getMap(map);
      const fn = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
        for (const e of events) {
          if (e.target === root) {
            for (const k of (e as Y.YMapEvent<unknown>).keysChanged) {
              if (root.has(k)) touched.push({ map, id: k });
              else deleted.add(k);
            }
          } else if (typeof e.path[0] === "string") touched.push({ map, id: e.path[0] });
        }
      };
      root.observeDeep(fn);
      return fn;
    };
    watch("artboards");
    watch("sections");
    try {
      Y.applyUpdate(scratch, update);
    } catch {
      return "update does not decode";
    }
    const seen = new Set<string>();
    for (const t of touched) {
      const key = `${t.map}/${t.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = scratch.getMap(t.map).get(t.id);
      if (entry === undefined) continue;
      // Readers use Y.Map getters; a plain object that parses would still break them (audit 2026-12-09).
      if (!(entry instanceof Y.Map)) return `${key}: not a Y.Map`;
      // Y.Map.toJSON() loses this key when assigning it to an ordinary object, so no schema would see it.
      if (entry.has("__proto__")) return `${key}: __proto__ unknown key`;
      // A checklist row is its own shared map, so a tick and a text edit on one row both survive (cards fix round 1).
      // Any other key holds a plain value: toJSON flattens a nested shared type, while the checks below also read raw
      // values (`type`, `parentId`), so a Y.Text type would pass the schema and skip the frame cap (audit 2026-12-15).
      const card = t.map === "artboards" && entry.get("type") === CANVAS_CARD_NODE_TYPE;
      for (const [k, v] of entry) {
        if (card && isCardRowKey(k)) {
          if (!(v instanceof Y.Map)) return `${key}: ${k} is not a shared map`;
          if (v.has("__proto__")) return `${key}: ${k}.__proto__ unknown key`;
        } else if (v instanceof Y.AbstractType) return `${key}: ${k} is a nested shared type`;
      }
      const json = entry.toJSON();
      const problem = entityProblem(t.map, t.id, json) ?? parentProblem(scratch, t.map, t.id, json) ?? bindingProblem(doc, opts, t.map, t.id, json) ?? viewProblem(scratch, t.map, t.id, json) ?? snapshotProblem(doc, t.map, t.id, json) ?? sectionProblem(doc, t.map, t.id, json) ?? partProblem(doc, scratch, t.map, t.id, json) ?? orderProblem(doc, t.map, t.id, json);
      if (problem) return problem;
      // A pinned panel's source, library, version and targets never change after the pin ("Settled design" 4).
      const prior = t.map === "artboards" ? doc.getMap("artboards").get(t.id) : undefined;
      if (prior instanceof Y.Map && prior.get("type") === LIVE_PANEL_NODE_TYPE) {
        const was = prior.toJSON();
        for (const k of ["type", "libraryId", "version", "source", "targetIds"] as const) {
          if (JSON.stringify(was[k]) !== JSON.stringify(json[k])) return `${key}: ${k} of a pinned panel cannot change`;
        }
      }
    }
    // A frame may not grow past its child limit: peers each pass the insert check alone, and a reparent has none
    // (audit 2026-12-09 #63, #66). A frame already over the limit may still shrink or stay as it is.
    const grown = new Set<string>();
    for (const key of seen) {
      if (!key.startsWith("artboards/")) continue;
      const e = scratch.getMap("artboards").get(key.slice("artboards/".length));
      if (e instanceof Y.Map && isNativeNodeType(e.get("type")) && typeof e.get("parentId") === "string") grown.add(e.get("parentId") as string);
    }
    if (grown.size) {
      const countIn = (d: Y.Doc) => {
        const n = new Map<string, number>();
        for (const [, e] of d.getMap("artboards")) {
          if (e instanceof Y.Map && isNativeNodeType(e.get("type"))) n.set(e.get("parentId") as string, (n.get(e.get("parentId") as string) ?? 0) + 1);
        }
        return n;
      };
      const after = countIn(scratch);
      const before = countIn(doc);
      for (const fid of grown) {
        const a = after.get(fid) ?? 0;
        if (a > FRAME_CHILDREN_MAX && a > (before.get(fid) ?? 0)) return `artboards/${fid}: a frame holds at most ${FRAME_CHILDREN_MAX} nodes`;
      }
    }
    // A frame retyped in place must not leave its layers under a parent that cannot hold them (audit 2026-12-15). No op
    // retypes a frame; membership moves retype only cards and layers.
    const retyped = new Set<string>();
    for (const key of seen) {
      if (!key.startsWith("artboards/")) continue;
      const id = key.slice("artboards/".length);
      const was = doc.getMap("artboards").get(id);
      const now = scratch.getMap("artboards").get(id);
      if (was instanceof Y.Map && now instanceof Y.Map && was.get("type") === "frame" && now.get("type") !== "frame") retyped.add(id);
    }
    if (retyped.size) {
      for (const [id, entry] of scratch.getMap("artboards")) {
        if (seen.has(`artboards/${id}`) || !(entry instanceof Y.Map)) continue;
        const pid = entry.get("parentId");
        if (typeof pid === "string" && retyped.has(pid)) {
          const problem = parentProblem(scratch, "artboards", id, entry.toJSON());
          if (problem) return problem;
        }
      }
    }
    // A removed frame or section must not leave entries pointing at it that the update did not also fix.
    if (deleted.size) {
      for (const [id, entry] of scratch.getMap("artboards")) {
        if (seen.has(`artboards/${id}`) || !(entry instanceof Y.Map)) continue;
        const pid = entry.get("parentId");
        if (typeof pid === "string" && deleted.has(pid)) {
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

/**
 * An item node's or a section's order key, when the update sets or changes it: nextOrderIndex extends the last key with
 * generateKeyBetween, which throws on a malformed one (audit 2026-12-15). A key saved before this check is not looked
 * at, so a stored canvas still loads, moves and reorders (reorder rewrites a broken key).
 */
function orderProblem(before: Y.Doc, map: "artboards" | "sections", id: string, value: unknown): string | null {
  const v = value as { type?: unknown; orderIndex?: unknown };
  if (map === "artboards" && v.type !== "item") return null;
  if (typeof v.orderIndex !== "string") return null;
  const prior = before.getMap(map).get(id);
  if (prior instanceof Y.Map && prior.get("orderIndex") === v.orderIndex) return null;
  try {
    generateKeyBetween(v.orderIndex, null);
  } catch {
    return `${map}/${id}: orderIndex is not a valid ordering key`;
  }
  return null;
}

/**
 * Maker layer structure: a native node (text, layer, shape, swatch) must sit in an existing frame, and a frame or a
 * live panel may sit only in a section or at the root. Checked against the doc after the update (`scratch`).
 */
/** A live group, or one a peer deleted meanwhile: its members read as ungrouped (review BLOCK 2). */
const groupRef = (doc: Y.Doc, pid: unknown): boolean => (typeof pid === "string" && doc.getMap("sections").has(pid)) || deletedGroup(doc, pid);

function parentProblem(doc: Y.Doc, map: "artboards" | "sections", id: string, value: unknown): string | null {
  if (map !== "artboards") return null;
  const v = value as { type?: unknown; parentId?: unknown };
  const parentOf = (pid: unknown) => {
    const p = typeof pid === "string" ? doc.getMap("artboards").get(pid) : undefined;
    return p instanceof Y.Map ? p.get("type") : undefined;
  };
  if (isNativeNodeType(v.type) && parentOf(v.parentId) !== "frame") return `${map}/${id}: parentId must be a frame`;
  // A page view (S3a-2a) is presentation only and takes no layers.
  if (isNativeNodeType(v.type) && isSitePageView((doc.getMap("artboards").get(v.parentId as string) as Y.Map<unknown>).toJSON())) {
    return `${map}/${id}: parent ${String(v.parentId)} is a page view; it takes no layers`;
  }
  if (v.type === "frame" && v.parentId != null && !groupRef(doc, v.parentId)) return `${map}/${id}: a frame's parent must be a section`;
  // A pinned generated panel sits at the root or in a section, like a frame (roadmap 2026-12-08 wave 0).
  if (v.type === LIVE_PANEL_NODE_TYPE && v.parentId != null && !groupRef(doc, v.parentId)) {
    return `${map}/${id}: a live panel's parent must be a section`;
  }
  // A card (W3 cards slice 1) sits at the root or in a section, like a live panel.
  if (v.type === CANVAS_CARD_NODE_TYPE && v.parentId != null && !groupRef(doc, v.parentId)) {
    return `${map}/${id}: a card's parent must be a section`;
  }
  // An item node sits in a section or is an attached part of another item node; a frame is never its parent and
  // a parent that is gone is refused (audit 2026-12-09).
  if (v.type === "item" && v.parentId != null && !groupRef(doc, v.parentId) && parentOf(v.parentId) !== "item") {
    return `${map}/${id}: an item's parent must be a section or an item`;
  }
  return null;
}

/**
 * S3a-2a B4: `sitePage` belongs only on a site frame, and a frame that is a page view after the update holds no
 * layers, including the ones it had before a peer turned it into a view.
 */
function viewProblem(doc: Y.Doc, map: "artboards" | "sections", id: string, value: unknown): string | null {
  const v = value as { type?: unknown; makeType?: unknown; sitePage?: unknown };
  if (map !== "artboards" || v.type !== "frame" || v.sitePage === undefined) return null;
  if (v.makeType !== "site") return `${map}/${id}: sitePage is allowed only on a site frame`;
  for (const [, e] of doc.getMap("artboards")) {
    if (e instanceof Y.Map && isNativeNodeType(e.get("type")) && e.get("parentId") === id) return `${map}/${id}: a page view takes no layers`;
  }
  return null;
}

/**
 * A detached part's copy (`embedded`) that the update adds or changes must be a bounded palette or prompt snapshot (C2
 * review WARN 5). One the update leaves as it was is not checked, so a node saved with another shape still moves.
 */
function snapshotProblem(before: Y.Doc, map: "artboards" | "sections", id: string, value: unknown): string | null {
  const v = value as { type?: unknown; embedded?: unknown };
  if (map !== "artboards" || v.type !== "item" || v.embedded == null) return null;
  const prior = before.getMap("artboards").get(id);
  if (prior instanceof Y.Map && JSON.stringify(prior.get("embedded") ?? null) === JSON.stringify(v.embedded)) return null;
  const r = PartSnapshotSchema.safeParse(v.embedded);
  return r.success ? null : `${map}/${id}: embedded is not a valid part snapshot`;
}

/**
 * A section (group) never gets a parent: groups do not nest. A section that had one before this check stays
 * saveable; only an update that sets or changes it is refused. Name length is the ops' rule (GROUP_NAME_MAX on create,
 * rename, duplicate and paste), not the gate's, so a longer name saved earlier still moves, pastes and undoes (review W4).
 */
function sectionProblem(before: Y.Doc, map: "artboards" | "sections", id: string, value: unknown): string | null {
  if (map !== "sections") return null;
  const v = value as { parentId?: unknown };
  if (v.parentId == null) return null;
  const prior = before.getMap("sections").get(id);
  if (prior instanceof Y.Map && prior.get("parentId") === v.parentId) return null;
  return `${map}/${id}: a group cannot have a parent`;
}

/**
 * An attached part shows its parent's library item. A peer's Explode and another peer's Replace of the same node can
 * each pass alone; merged, the node would hold another item's parts (review BLOCK 3). Refused when the update makes the
 * pair: a new or re-bound attached part, or a parent whose item changes while it has attached parts. A pair saved
 * before this check stays saveable.
 */
function partProblem(before: Y.Doc, after: Y.Doc, map: "artboards" | "sections", id: string, value: unknown): string | null {
  if (map !== "artboards") return null;
  const v = value as { type?: unknown; part?: unknown; parentId?: unknown; itemId?: unknown; detachedFrom?: unknown };
  if (v.type !== "item") return null;
  const prior = before.getMap("artboards").get(id);
  const was = prior instanceof Y.Map ? { itemId: prior.get("itemId"), parentId: prior.get("parentId") } : null;
  const parentItem = (d: Y.Doc, pid: unknown) => {
    const m = typeof pid === "string" ? d.getMap("artboards").get(pid) : undefined;
    return m instanceof Y.Map && m.get("type") === "item" ? m.get("itemId") : undefined;
  };
  if (v.part != null && !v.detachedFrom && typeof v.parentId === "string") {
    const now = parentItem(after, v.parentId);
    if (now !== undefined && now !== v.itemId) {
      const legacy = was && was.itemId === v.itemId && was.parentId === v.parentId && parentItem(before, v.parentId) === now;
      if (!legacy) return `${map}/${id}: an attached part must show its item's library item`;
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

/** A lookup miss can also mean out of scope. Only copy a reference already on the canvas before this update. */
function isSnapshotCopy(before: Y.Doc, node: CanvasItemNode): boolean {
  const { part } = node;
  if (!node.detachedFrom || node.subdocGuid != null || node.cache.cover != null) return false;
  if ((part !== "palette" && part !== "prompt") || !CANVAS_SPEC[node.itemKind].detachable.includes(part)) return false;
  const snapshot = PartSnapshotSchema.safeParse(node.embedded);
  if (!snapshot.success || !Object.hasOwn(snapshot.data, part)) return false;
  for (const source of before.getMap("artboards").values()) {
    if (source instanceof Y.Map && source.get("type") === "item" && source.get("itemId") === node.itemId &&
        source.get("itemKind") === node.itemKind && source.get("part") === part) return true;
  }
  return false;
}

/** A layer the update adds, or whose item, part or media it changes, must be bound to the item it names. */
function bindingProblem(before: Y.Doc, opts: UpdateCheckOptions, map: "artboards" | "sections", id: string, value: unknown): string | null {
  if (map !== "artboards") return null;
  const v = value as Record<string, unknown>;
  const prior = before.getMap("artboards").get(id);
  const old = prior instanceof Y.Map ? prior.toJSON() as Record<string,unknown> : {};
  if (opts.subdocExists && v.subdocGuid != null && old.subdocGuid !== v.subdocGuid &&
    (typeof v.subdocGuid !== "string" || !opts.subdocExists(v.subdocGuid))) return `${map}/${id}: subdocument not registered`;
  if (!opts.resolveItem) return null;
  try {
    if (typeof v.fontItemId === "string" && v.fontItemId !== old.fontItemId &&
        opts.resolveItem(v.fontItemId)?.kind !== "font-family") return `${map}/${id}: font item not found`;
    if (v.type === "item") {
      const cover=(v.cache as {cover?:unknown})?.cover;
      const oldCover=(old.cache as {cover?:unknown})?.cover;
      // Losing the detach marker or the snapshot would turn a copy back into a live reference.
      const snapshotChanged = old.detachedFrom !== v.detachedFrom ||
        (old.detachedFrom && (old.subdocGuid !== v.subdocGuid || JSON.stringify(old.embedded) !== JSON.stringify(v.embedded)));
      if (old.type !== "item" || old.itemId !== v.itemId || old.itemKind !== v.itemKind || old.part !== v.part || oldCover !== cover || snapshotChanged) {
        const item=opts.resolveItem(String(v.itemId));
        if (!item && prior === undefined && isSnapshotCopy(before, v as CanvasItemNode)) return null;
        if (!item && v.itemKind==="image" && v.part==null && cover==null && opts.allowMissingGeneratedItem?.(String(v.itemId))) return null;
        if (!item || item.kind!==v.itemKind) return `${map}/${id}: item not found or wrong kind`;
        if (cover!=null) {
          const ref=item.cover?.media;
          const expected=ref?.root==="remote" ? ref.url : ref ? `${opts.mediaPathPrefix ?? ""}/media/${ref.root}/${encodeMediaPath(ref.path)}` : null;
          if (cover!==expected) return `${map}/${id}: cover does not belong to item`;
        }
      }
      return null;
    }
  } catch (error) {
    opts.onItemReadError?.(error);
    return `${map}/${id}: item reference could not be read`;
  }
  if (v.type !== "layer") return null;
  if (prior instanceof Y.Map && prior.get("type") === "layer" && bindingKey(prior.toJSON() as Record<string, unknown>) === bindingKey(v)) return null;
  let item: LayerSourceItem | null;
  try {
    item = opts.resolveItem(String(v.itemId));
  } catch (error) {
    opts.onItemReadError?.(error);
    return `${map}/${id}: the item behind this layer could not be read`;
  }
  const problem = layerBindingProblem(
    { itemId: String(v.itemId), itemKind: v.itemKind as never, part: (v.part as string | null) ?? null, media: v.media as never, mediaKind: v.mediaKind as never },
    item,
  );
  return problem ? `${map}/${id}: ${problem}` : null;
}
