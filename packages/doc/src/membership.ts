import * as Y from "yjs";
import { generateKeyBetween } from "fractional-indexing";
import { CANVAS_CARD_NODE_TYPE, CANVAS_SPEC, FRAME_CHILDREN_MAX, isCardRowKey, isNativeNodeType, type ItemKind } from "@stash/schema";
import { getFrame, layerBindingProblem, layerSourceFor, type LayerSourceItem } from "./maker-ops.ts";
import { createUndoManager, DETACH_META, docInternals, frameChildIds, isSitePageView, LOCAL, nextOrderIndex, partsOf, root, type DetachRecord, type OpOrigin } from "./ops.ts";
import { entityProblem, updateProblem, type UpdateCheckOptions } from "./validate.ts";
import { deletedGroup, groupAbove, refitGroupsOf } from "./group-bounds.ts";

const { tx, patch, get, touch } = docInternals;
type Json = Record<string, any>;
const MEDIA_LAYER_KINDS: readonly ItemKind[] = ["image", "video", "gif", "motion"];
const ASSET_PART_RE = /^assets\[\d+\]$/;
export interface MembershipState { type: string; parentId: string | null }
export interface MembershipStep { id: string; set: Record<string, unknown>; before: MembershipState; after: MembershipState }
export interface CardDraw { title: string; cover: string | null; width: number; height: number; colors?: string[] }
export interface MembershipPlan { steps: (MembershipStep & { orderIndex: string })[] }
export const ITEM_LOADING = "its library item is still loading; move it again";
const label = (n: Json) => (typeof n.name === "string" && n.name ? n.name : "item");
const checkNext = (id: string, cur: Json, set: Record<string, unknown>): string | null => {
  const p = entityProblem("artboards", id, { ...cur, ...set });
  return p ? `it would not be valid (${p.replace(`artboards/${id}: `, "")})` : null;
};
function frameTakeProblem(doc: Y.Doc, frameId: string, n = 1, extra = 0): string | null {
  const frame = getFrame(doc, frameId);
  if (!frame) return "the frame is gone";
  if (frame.locked) return "the frame is locked";
  if (frame.visible === false) return "the frame is hidden";
  if (isSitePageView(frame)) return "a page view takes no layers";
  if (frameChildIds(doc, frameId).length + extra + n > FRAME_CHILDREN_MAX) return `the frame is full (${FRAME_CHILDREN_MAX} nodes)`;
  return null;
}
export function planCardToLayer(doc: Y.Doc, id: string, frameId: string, item: LayerSourceItem | null | undefined, extra = 0): MembershipStep | string {
  const cur = get<Json>(doc, "artboards", id);
  if (!cur || cur.type !== "item") return "it is not a canvas card";
  if (cur.locked) return "it is locked";
  if (cur.genJobId) return "it is still being generated";
  if (cur.subdocGuid != null || cur.embedded != null) return "it holds detached text, which a frame layer cannot keep";
  if (cur.detachedFrom) return "it is a detached part; a frame layer cannot keep that link";
  if (partsOf(doc, id).length) return "it is exploded; move its parts one by one";
  if (cur.parentId != null && !root(doc, "sections").has(cur.parentId) && !deletedGroup(doc, cur.parentId)) return "it is attached to another card";
  if (!(MEDIA_LAYER_KINDS as readonly string[]).includes(cur.itemKind)) return `a ${cur.itemKind} card stays a card; only images, videos, GIFs and motion join a frame`;
  const part = (cur.part ?? null) as string | null;
  if (part !== null && !ASSET_PART_RE.test(part)) return `its part ${part} has no image to draw in a frame`;
  if (!(cur.scaleX > 0 && cur.scaleY > 0)) return "it is flipped or scaled to zero";
  if (item === undefined) return ITEM_LOADING;
  if (item === null) return "its library item is gone";
  if (item.id !== cur.itemId || item.kind !== cur.itemKind) return "its library item does not match";
  const frame = frameTakeProblem(doc, frameId, 1, extra);
  if (frame) return frame;
  const set: Record<string, unknown> = { type: "layer", parentId: frameId };
  const kept = cur.media && cur.mediaKind ? { itemId: cur.itemId, itemKind: cur.itemKind, part, media: cur.media, mediaKind: cur.mediaKind } : null;
  if (kept && layerBindingProblem(kept, item)) return "its media from its last time in a frame is no longer its library item's";
  if (!kept) {
    const src = layerSourceFor(item, part);
    if (typeof src === "string") return src;
    set.media = src.media; set.mediaKind = src.mediaKind;
  }
  if (cur.fit === undefined) set.fit = "cover";
  if (cur.role === undefined) set.role = null;
  return checkNext(id, cur, set) ?? { id, set, before: { type: "item", parentId: cur.parentId ?? null }, after: { type: "layer", parentId: frameId } };
}
export function planLayerToCard(doc: Y.Doc, id: string, item: LayerSourceItem | null | undefined, cache: CardDraw | null): MembershipStep | string {
  const cur = get<Json>(doc, "artboards", id);
  if (!cur || !isNativeNodeType(cur.type)) return "it is not a frame layer";
  if (cur.locked) return "it is locked";
  if (cur.type !== "layer") return `a ${cur.type} layer has no library item, so it stays in a frame`;
  if (Array.isArray(cur.anim) && cur.anim.length) return "it has motion steps, which a card cannot keep";
  if (cur.linkTo !== undefined) return "it links to a screen, which a card cannot keep";
  if (cur.trimIn !== undefined || cur.trimOut !== undefined) return "it has video trims, which a card cannot keep";
  if (!(MEDIA_LAYER_KINDS as readonly string[]).includes(cur.itemKind)) return `a ${cur.itemKind} layer stays in its frame`;
  const part = (cur.part ?? null) as string | null;
  if (part !== null && !ASSET_PART_RE.test(part)) return `its part ${part} has no card view`;
  if (!(cur.scaleX > 0 && cur.scaleY > 0)) return "it is flipped or scaled to zero";
  if (item === null) return "its library item is gone";
  if (item === undefined || !cache) return ITEM_LOADING;
  if (item.id !== cur.itemId || item.kind !== cur.itemKind) return "its library item does not match";
  const frame = getFrame(doc, cur.parentId);
  if (!frame) return "its frame is gone";
  const parentId = typeof frame.parentId === "string" && root(doc, "sections").has(frame.parentId) ? frame.parentId : null;
  const set: Record<string, unknown> = { type: "item", parentId, cache, ...(cur.display === undefined ? { display: CANVAS_SPEC[cur.itemKind as ItemKind].defaultDisplay } : {}) };
  return checkNext(id, cur, set) ?? { id, set, before: { type: "layer", parentId: cur.parentId }, after: { type: "item", parentId } };
}
export function planLayerAcross(doc: Y.Doc, id: string, frameId: string, extra = 0): MembershipStep | string {
  const cur = get<Json>(doc, "artboards", id);
  if (!cur || !isNativeNodeType(cur.type)) return "it is not a frame layer";
  if (cur.locked) return "it is locked";
  if (cur.parentId === frameId) return "it is already in that frame";
  return frameTakeProblem(doc, frameId, 1, extra) ?? { id, set: { parentId: frameId }, before: { type: cur.type, parentId: cur.parentId }, after: { type: cur.type, parentId: frameId } };
}
export function orderMembership(doc: Y.Doc, steps: readonly MembershipStep[]): MembershipPlan | string {
  const order = (id: string) => String(get<Json>(doc, "artboards", id)?.orderIndex ?? "");
  const sorted = [...steps].sort((a, b) => (order(a.id) < order(b.id) ? -1 : order(a.id) > order(b.id) ? 1 : a.id < b.id ? -1 : 1));
  try {
    let key = "";
    return { steps: sorted.map((s, i) => ({ ...s, orderIndex: (key = i ? generateKeyBetween(key, null) : nextOrderIndex(doc)) })) };
  } catch {
    return "the canvas order keys are damaged; reload the canvas";
  }
}
export function applyMembership(doc: Y.Doc, plan: MembershipPlan, origin: OpOrigin): void {
  if (!plan.steps.length) return;
  tx(doc, origin, () => {
    const left = new Set<string>();
    for (const s of plan.steps) {
      const m = root(doc, "artboards").get(s.id) as Y.Map<unknown> | undefined;
      if (!m) continue;
      const g = groupAbove(doc, s.id);
      if (g) left.add(g);
      const { type, parentId, ...rest } = s.set;
      m.set("type", type ?? s.after.type);
      m.set("parentId", parentId === undefined ? s.after.parentId : parentId);
      m.set("orderIndex", s.orderIndex);
      patch(doc, "artboards", s.id, rest);
    }
    refitGroupsOf(doc, plan.steps.map((s) => s.id), [...left].filter((g) => root(doc, "sections").has(g)));
    touch(doc);
  });
}

// ---------- undo / redo safety ----------
const META = "membership";
type UndoStackItem = { meta: Map<unknown, unknown>; deletions: Parameters<typeof Y.isDeleted>[0] };
export function markMembershipStep(um: Y.UndoManager, steps: readonly MembershipStep[]): void {
  const top = um.undoStack.at(-1) as UndoStackItem | undefined;
  if (!top || !steps.length) return;
  const prev = (top.meta.get(META) as MembershipStep[] | undefined) ?? [];
  top.meta.set(META, [...prev, ...steps.map((s) => ({ id: s.id, set: {}, before: s.before, after: s.after }))]);
}
export function trackMembership(um: Y.UndoManager): () => void {
  const onAdded = (e: { stackItem: UndoStackItem }) => {
    const from = (um as unknown as { currStackItem: UndoStackItem | null }).currStackItem;
    const rec = from?.meta.get(META);
    if (rec && e.stackItem !== from) e.stackItem.meta.set(META, rec);
  };
  um.on("stack-item-added", onAdded as never);
  return () => um.off("stack-item-added", onAdded as never);
}
interface DryStep { item: UndoStackItem; update: Uint8Array; bound: string[]; loss: "card" | "row" | "note" | null; detach: string | null }
function partCopies(doc: Y.Doc, r: DetachRecord): number {
  let n = 0;
  for (const [, m] of doc.getMap("artboards")) {
    if (m instanceof Y.Map && m.get("type") === "item" && m.get("part") === r.part &&
      (m.get("detachedFrom") === r.sourceId || (m.get("parentId") === r.sourceId && !m.get("detachedFrom")))) n++;
  }
  return n;
}
function detachProblem(doc: Y.Doc, after: Y.Doc, item: UndoStackItem, dir: "undo" | "redo"): string | null {
  for (const r of (item.meta.get(DETACH_META) as DetachRecord[] | undefined) ?? []) {
    if (partCopies(doc, r) > 0 && partCopies(after, r) === 0) return "someone else detached this part too, and this step would remove it from the canvas";
    if (dir !== "undo") continue;
    const copy = doc.getMap("artboards").get(r.copyId) as unknown as { _item?: { id: { client: number } } | null } | undefined;
    if (copy instanceof Y.Map && copy._item && copy._item.id.client !== doc.clientID) {
      return "someone else detached this part at the same time and their copy stays, so this step cannot be taken back";
    }
  }
  return null;
}
const cardContent = (k: string) => k === "title" || k === "body" || isCardRowKey(k);
const noteContent = (k: string) => k === "referenceNote" || k === "referenceRole";
const rowContent = (k: string) => k === "text" || k === "done";
function holdsForeign(m: Y.Map<unknown>, me: number, content: (k: string) => boolean): boolean {
  for (const [k, item] of (m as unknown as { _map: Map<string, { deleted: boolean; id: { client: number }; content: { type?: unknown } }> })._map) {
    if (item.deleted || !content(k)) continue;
    if (item.id.client !== me) return true;
    if (item.content.type instanceof Y.Map && holdsForeign(item.content.type, me, rowContent)) return true;
  }
  return false;
}
function cardLoss(doc: Y.Doc, after: Y.Doc, item: UndoStackItem): DryStep["loss"] {
  const then = after.getMap("artboards");
  for (const [id, m] of doc.getMap("artboards")) {
    if (!(m instanceof Y.Map)) continue;
    const type = m.get("type"), next = then.get(id);
    if ((type === "item" || type === "layer") && !(next instanceof Y.Map) && holdsForeign(m, doc.clientID, noteContent)) return "note";
    if (type !== CANVAS_CARD_NODE_TYPE) continue;
    if (!(next instanceof Y.Map)) { if (holdsForeign(m, doc.clientID, cardContent)) return "card"; continue; }
    for (const [k, v] of m) if (isCardRowKey(k) && v instanceof Y.Map && !(next.get(k) instanceof Y.Map) && holdsForeign(v, doc.clientID, rowContent)) return "row";
  }
  const gone = (doc.getMap("artboards") as unknown as { _map: Map<string, Y.Item> })._map;
  for (const [id, next] of then) {
    if (!(next instanceof Y.Map) || doc.getMap("artboards").has(id)) continue;
    const old = gone.get(id)?.content;
    const was = old instanceof Y.ContentType ? (old.type as unknown as { _map: Map<string, Y.Item> })._map : null;
    for (const [k, it] of was ?? []) if (noteContent(k) && it.id.client !== doc.clientID && !Y.isDeleted(item.deletions, it.id)) return "note";
  }
  return null;
}
function dryStep(doc: Y.Doc, um: Y.UndoManager, dir: "undo" | "redo"): DryStep | null {
  const copy = new Y.Doc({ gc: false });
  copy.clientID = doc.clientID;
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  const dry = createUndoManager(copy, LOCAL);
  try {
    dry.undoStack = um.undoStack.slice();
    dry.redoStack = um.redoStack.slice();
    if (!(dir === "undo" ? dry.undo() : dry.redo())) return null;
    const item = (dir === "undo" ? um.undoStack[dry.undoStack.length] : um.redoStack[dry.redoStack.length]) as unknown as UndoStackItem;
    const bound: string[] = [], live = root(doc, "artboards");
    for (const [id, m] of root(copy, "artboards")) {
      const itemId = m instanceof Y.Map ? m.get("itemId") : undefined, now = live.get(id)?.get("itemId");
      if (typeof itemId === "string" && typeof now === "string" && now !== itemId) bound.push(itemId);
    }
    return { item, update: Y.encodeStateAsUpdate(copy, Y.encodeStateVector(doc)), bound, loss: cardLoss(doc, copy, item), detach: detachProblem(doc, copy, item, dir) };
  } finally { dry.destroy(); copy.destroy(); }
}
export function undoStepItemIds(doc: Y.Doc, um: Y.UndoManager, dir: "undo" | "redo"): string[] {
  const step = dryStep(doc, um, dir), out = new Set<string>(step?.bound ?? []);
  for (const r of (step?.item.meta.get(META) as MembershipStep[] | undefined) ?? []) {
    const itemId = get<Json>(doc, "artboards", r.id)?.itemId;
    if (typeof itemId === "string") out.add(itemId);
  }
  return [...out];
}
export function membershipUndoProblem(doc: Y.Doc, um: Y.UndoManager, dir: "undo" | "redo", opts: UpdateCheckOptions = {}): string | null {
  const step = dryStep(doc, um, dir);
  if (!step) return null;
  const rec = step.item.meta.get(META) as MembershipStep[] | undefined;
  const plain = rec?.length ? membershipProblem(doc, rec, dir) : null;
  if (plain) return plain;
  if (step.loss) return `someone else changed this ${step.loss} since, so this step cannot be taken back`;
  if (step.detach) return step.detach;
  const p = updateProblem(doc, step.update, opts);
  if (!p) return null;
  const why = p.replace(/^[a-z]+\/[^:]+: /, "");
  if (/\bitem\b|cover|binding/.test(why)) return `its library item is gone or changed, so this step cannot be taken back (${why})`;
  return rec?.length ? "someone else moved it at the same time, so this step cannot be taken back" : `this step cannot be taken back: the canvas would not be valid (${why})`;
}
function membershipProblem(doc: Y.Doc, rec: readonly MembershipStep[], dir: "undo" | "redo"): string | null {
  const adding = new Map<string, number>();
  for (const r of rec) {
    const cur = get<Json>(doc, "artboards", r.id);
    if (!cur) continue;
    const want = dir === "undo" ? r.before : r.after, left = dir === "undo" ? r.after : r.before, name = label(cur);
    if (cur.type !== left.type || (cur.parentId ?? null) !== left.parentId) return `${name} was moved by someone else since`;
    if (isNativeNodeType(want.type)) {
      if (!want.parentId || !getFrame(doc, want.parentId)) return `${name}: its frame was deleted, so it stays a card`;
      if (isSitePageView(getFrame(doc, want.parentId))) return `${name}: its frame is now a page view`;
      if (cur.parentId !== want.parentId) adding.set(want.parentId, (adding.get(want.parentId) ?? 0) + 1);
    } else if (want.parentId != null && !root(doc, "sections").has(want.parentId)) return `${name}: its section was deleted`;
  }
  for (const [fid, n] of adding) if (frameChildIds(doc, fid).length + n > FRAME_CHILDREN_MAX) return `the frame is full (${FRAME_CHILDREN_MAX} nodes)`;
  return null;
}
