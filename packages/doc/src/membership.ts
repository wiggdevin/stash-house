/**
 * Frame membership of one node (N4 fix 1, review of 21390cd). A move between a top-level card and a frame layer keeps
 * the node: the same id and the same Y.Map change `type`, `parentId` and `orderIndex` in place, so two peers moving
 * the same card converge to one node and a peer's concurrent field edit survives. Both shapes parse with catchall
 * schemas, so a key only one shape reads (a card's `viewCrop`, a layer's `fit`) stays on the node and comes back on
 * the return trip. No new key, node type or schema version.
 *
 * Plan, then apply: every step is built and checked (bounds, parent, capacity, kind, source item) before the first
 * write; `applyMembership` only patches. A field one shape cannot carry (a layer's motion, link or trims, a cover
 * part) refuses the move instead of dropping the field.
 */
import * as Y from "yjs";
import { generateKeyBetween } from "fractional-indexing";
import { CANVAS_CARD_NODE_TYPE, CANVAS_SPEC, FRAME_CHILDREN_MAX, isCardRowKey, isNativeNodeType, type ItemKind } from "@stash/schema";
import { getFrame, layerBindingProblem, layerSourceFor, type LayerSourceItem } from "./maker-ops.ts";
import { createUndoManager, DETACH_META, docInternals, frameChildIds, isSitePageView, LOCAL, nextOrderIndex, partsOf, root, type DetachRecord, type OpOrigin } from "./ops.ts";
import { entityProblem, updateProblem, type UpdateCheckOptions } from "./validate.ts";
import { deletedGroup, groupAbove, refitGroupsOf } from "./group-bounds.ts";

const { tx, patch, get, touch } = docInternals;
type Json = Record<string, any>;

/** Item kinds whose card can be a frame layer and back: they draw one image or video. */
export const MEDIA_LAYER_KINDS: readonly ItemKind[] = ["image", "video", "gif", "motion"];
/** Card parts a layer can also draw: one asset of the item (`cover` is a layer-only part). */
const ASSET_PART_RE = /^assets\[\d+\]$/;

/** The node's type and parent before and after a step; undo and redo are checked against these. */
export interface MembershipState {
  type: string;
  parentId: string | null;
}
export interface MembershipStep {
  id: string;
  /** Keys the step writes besides `orderIndex` (assigned at apply time, in stack order). */
  set: Record<string, unknown>;
  before: MembershipState;
  after: MembershipState;
}
export interface CardDraw {
  title: string;
  cover: string | null;
  width: number;
  height: number;
  colors?: string[];
}

/** The reason a plan gives while a node's library item is not known yet. */
export const ITEM_LOADING = "its library item is still loading; move it again";

const label = (n: Json) => (typeof n.name === "string" && n.name ? n.name : "item");
const checkNext = (id: string, cur: Json, set: Record<string, unknown>): string | null => {
  const p = entityProblem("artboards", id, { ...cur, ...set });
  return p ? `it would not be valid (${p.replace(`artboards/${id}: `, "")})` : null;
};

/** Why a frame cannot take `n` more layers, or null. */
export function frameTakeProblem(doc: Y.Doc, frameId: string, n = 1, extra = 0): string | null {
  const frame = getFrame(doc, frameId);
  if (!frame) return "the frame is gone";
  if (frame.locked) return "the frame is locked";
  if (frame.visible === false) return "the frame is hidden";
  if (isSitePageView(frame)) return "a page view takes no layers";
  if (frameChildIds(doc, frameId).length + extra + n > FRAME_CHILDREN_MAX) return `the frame is full (${FRAME_CHILDREN_MAX} nodes)`;
  return null;
}

/**
 * A top-level card becoming a layer of `frameId` in place, or why it cannot. `item` is its library item (undefined
 * while it loads, null when it is gone). `extra` counts layers other steps of the same move add to that frame first.
 */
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
  // Media from an earlier trip as a layer comes back with it. When it is no longer this item's (the library item's
  // media was replaced since), the move is refused rather than draw other media in its place (review WARN 7).
  const kept = cur.media && cur.mediaKind ? { itemId: cur.itemId, itemKind: cur.itemKind, part, media: cur.media, mediaKind: cur.mediaKind } : null;
  if (kept && layerBindingProblem(kept, item)) return "its media from its last time in a frame is no longer its library item's";
  if (!kept) {
    const src = layerSourceFor(item, part);
    if (typeof src === "string") return src;
    set.media = src.media;
    set.mediaKind = src.mediaKind;
  }
  if (cur.fit === undefined) set.fit = "cover";
  if (cur.role === undefined) set.role = null;
  const bad = checkNext(id, cur, set);
  if (bad) return bad;
  return { id, set, before: { type: "item", parentId: cur.parentId ?? null }, after: { type: "layer", parentId: frameId } };
}

/**
 * A frame layer becoming a top-level card in place, or why it cannot. `cache` is the card's draw cache for `item`
 * (the web builds it from the item summary). The card goes where its frame sits (its section, or the root).
 */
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
  const set: Record<string, unknown> = { type: "item", parentId, cache };
  if (cur.display === undefined) set.display = CANVAS_SPEC[cur.itemKind as ItemKind].defaultDisplay;
  const bad = checkNext(id, cur, set);
  if (bad) return bad;
  return { id, set, before: { type: "layer", parentId: cur.parentId }, after: { type: "item", parentId } };
}

/** A frame layer moving into another frame (same id, same box), or why it cannot. */
export function planLayerAcross(doc: Y.Doc, id: string, frameId: string, extra = 0): MembershipStep | string {
  const cur = get<Json>(doc, "artboards", id);
  if (!cur || !isNativeNodeType(cur.type)) return "it is not a frame layer";
  if (cur.locked) return "it is locked";
  if (cur.parentId === frameId) return "it is already in that frame";
  const frame = frameTakeProblem(doc, frameId, 1, extra);
  if (frame) return frame;
  return { id, set: { parentId: frameId }, before: { type: cur.type, parentId: cur.parentId }, after: { type: cur.type, parentId: frameId } };
}

/** Checked steps with their new stack keys: what `applyMembership` writes. */
export interface MembershipPlan {
  steps: (MembershipStep & { orderIndex: string })[];
}

/**
 * Give planned steps their stack keys: on top of everything, keeping the nodes' prior visual order among themselves
 * (not the click order). Returns a reason instead when the document's keys cannot be extended.
 */
export function orderMembership(doc: Y.Doc, steps: readonly MembershipStep[]): MembershipPlan | string {
  const order = (id: string) => String(get<Json>(doc, "artboards", id)?.orderIndex ?? "");
  const sorted = [...steps].sort((a, b) => (order(a.id) < order(b.id) ? -1 : order(a.id) > order(b.id) ? 1 : a.id < b.id ? -1 : 1));
  try {
    let key = "";
    return {
      steps: sorted.map((s, i) => {
        key = i ? generateKeyBetween(key, null) : nextOrderIndex(doc);
        return { ...s, orderIndex: key };
      }),
    };
  } catch {
    return "the canvas order keys are damaged; reload the canvas";
  }
}

/**
 * Write a plan in one transaction. `type`, `parentId` and `orderIndex` are always written, even when unchanged, so two
 * peers moving the same node concurrently resolve to one peer's whole membership, never a mix. Plain map sets only:
 * nothing here throws on a plan whose nodes still exist (a node a peer deleted meanwhile is skipped).
 */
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
    // The group a card left or a layer joined through its frame fits its members again (review W1).
    refitGroupsOf(doc, plan.steps.map((s) => s.id), [...left].filter((g) => root(doc, "sections").has(g)));
    touch(doc);
  });
}

// ---------- undo and redo of a membership change ----------

const META = "membership";
type UndoStackItem = { meta: Map<unknown, unknown>; deletions: Parameters<typeof Y.isDeleted>[0] };

/** Record the membership changes of the newest undo step (the gesture that just applied them). */
export function markMembershipStep(um: Y.UndoManager, steps: readonly MembershipStep[]): void {
  const top = um.undoStack.at(-1) as UndoStackItem | undefined;
  if (!top || !steps.length) return;
  const prev = (top.meta.get(META) as MembershipStep[] | undefined) ?? [];
  top.meta.set(META, [...prev, ...steps.map((s) => ({ id: s.id, set: {}, before: s.before, after: s.after }))]);
}

/** Carry the record onto the redo (or undo) step Yjs creates when a marked step is undone (or redone). Returns the unsubscribe. */
export function trackMembership(um: Y.UndoManager): () => void {
  const onAdded = (e: { stackItem: UndoStackItem }) => {
    const from = (um as unknown as { currStackItem: UndoStackItem | null }).currStackItem;
    const rec = from?.meta.get(META);
    if (rec && e.stackItem !== from) e.stackItem.meta.set(META, rec);
  };
  um.on("stack-item-added", onAdded as never);
  return () => um.off("stack-item-added", onAdded as never);
}

/** The step Yjs would take for an undo (or redo), taken on a copy: the stack item it performs and the update it makes. */
interface DryStep {
  item: UndoStackItem;
  update: Uint8Array;
  /** Library items the step binds again on a node that binds another item now (a replace undone or redone). */
  bound: string[];
  /** A card, checklist row or reference note the step removes although another client wrote content into it since. */
  loss: "card" | "row" | "note" | null;
  /** Why the step, an undo or redo of a detach, would lose the part or take back a peer's copy; null when it would not. */
  detach: string | null;
}

/** Item nodes that are the recorded part: attached to its source, or a copy detached from it. */
function partCopies(doc: Y.Doc, r: DetachRecord): number {
  let n = 0;
  for (const [, m] of doc.getMap("artboards")) {
    if (!(m instanceof Y.Map) || m.get("type") !== "item" || m.get("part") !== r.part) continue;
    if (m.get("detachedFrom") === r.sourceId || (m.get("parentId") === r.sourceId && !m.get("detachedFrom"))) n++;
  }
  return n;
}

/**
 * Two tabs that detach one part at once write one copy key, and one tab's copy wins. Undo in the other tab then only
 * restores the attachment beside the winner's copy; a later redo or undo can remove both (C2 review BLOCK 1). An undo of
 * a detach whose copy a peer owns is refused, as is any detach step after which the part is neither attached nor a copy.
 */
function detachProblem(doc: Y.Doc, after: Y.Doc, item: UndoStackItem, dir: "undo" | "redo"): string | null {
  const recs = item.meta.get(DETACH_META) as DetachRecord[] | undefined;
  for (const r of recs ?? []) {
    if (partCopies(doc, r) > 0 && partCopies(after, r) === 0) return "someone else detached this part too, and this step would remove it from the canvas";
    if (dir !== "undo") continue;
    const copy = doc.getMap("artboards").get(r.copyId) as unknown as { _item?: { id: { client: number } } | null } | undefined;
    if (copy instanceof Y.Map && copy._item && copy._item.id.client !== doc.clientID) {
      return "someone else detached this part at the same time and their copy stays, so this step cannot be taken back";
    }
  }
  return null;
}

/** A card's content: title, body and rows. A peer's move, resize or lock does not count, as with frames. */
const cardContent = (k: string) => k === "title" || k === "body" || isCardRowKey(k);
/** A placement's reference note and role (review BLOCK 4). */
const noteContent = (k: string) => k === "referenceNote" || k === "referenceRole";
/** A row's content: text and tick (a rebalanced order key does not count). */
const rowContent = (k: string) => k === "text" || k === "done";

/** True when a live content key in `m`, or in a row map under it, was written by a client other than `me`. */
function holdsForeign(m: Y.Map<unknown>, me: number, content: (k: string) => boolean): boolean {
  for (const [k, item] of (m as unknown as { _map: Map<string, { deleted: boolean; id: { client: number }; content: { type?: unknown } }> })._map) {
    if (item.deleted || !content(k)) continue;
    if (item.id.client !== me) return true;
    if (item.content.type instanceof Y.Map && holdsForeign(item.content.type, me, rowContent)) return true;
  }
  return false;
}

/**
 * Undoing a card's creation (or an added row) deletes its shared map, and with it whatever a peer wrote into it since:
 * their title, body, rows, ticks and text (review WARN 4). Frames get the same refusal through the parent check on
 * their layers; a peer's move alone blocks neither.
 */
function cardLoss(doc: Y.Doc, after: Y.Doc, item: UndoStackItem): DryStep["loss"] {
  const then = after.getMap("artboards");
  for (const [id, m] of doc.getMap("artboards")) {
    if (!(m instanceof Y.Map)) continue;
    const type = m.get("type");
    // Undoing a placement deletes the node and a peer's note and role with it (review BLOCK 4).
    if ((type === "item" || type === "layer") && !(then.get(id) instanceof Y.Map) && holdsForeign(m, doc.clientID, noteContent)) return "note";
    if (type !== CANVAS_CARD_NODE_TYPE) continue;
    const next = then.get(id);
    if (!(next instanceof Y.Map)) {
      if (holdsForeign(m, doc.clientID, cardContent)) return "card";
      continue;
    }
    for (const [k, v] of m) if (isCardRowKey(k) && v instanceof Y.Map && !(next.get(k) instanceof Y.Map) && holdsForeign(v, doc.clientID, rowContent)) return "row";
  }
  // Undoing a delete brings the node back as it was when this client deleted it: a note or role a peer wrote into it at
  // the same time is not in this step's deletions, so it would not come back.
  const gone = (doc.getMap("artboards") as unknown as { _map: Map<string, Y.Item> })._map;
  for (const [id, next] of then) {
    if (!(next instanceof Y.Map) || doc.getMap("artboards").has(id)) continue;
    const old = gone.get(id)?.content;
    const was = old instanceof Y.ContentType ? (old.type as unknown as { _map: Map<string, Y.Item> })._map : null;
    for (const [k, it] of was ?? []) {
      if (noteContent(k) && it.id.client !== doc.clientID && !Y.isDeleted(item.deletions, it.id)) return "note";
    }
  }
  return null;
}

/**
 * Yjs pops past a step a peer fully overwrote (a no-op), so the step an undo performs is not always the top one
 * (review of 04e5fca, BLOCK 2). This takes the undo on a copy of the document, exactly as Yjs would, and says which
 * step it performed and what it changed; null when it would change nothing.
 */
function dryStep(doc: Y.Doc, um: Y.UndoManager, dir: "undo" | "redo"): DryStep | null {
  // No garbage collection: the values the step puts back are deleted items, which a collecting copy would drop.
  const copy = new Y.Doc({ gc: false });
  copy.clientID = doc.clientID;
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  const dry = createUndoManager(copy, LOCAL);
  try {
    dry.undoStack = um.undoStack.slice();
    dry.redoStack = um.redoStack.slice();
    const done = dir === "undo" ? dry.undo() : dry.redo();
    if (!done) return null;
    const stack = dir === "undo" ? um.undoStack : um.redoStack;
    const left = dir === "undo" ? dry.undoStack.length : dry.redoStack.length;
    const item = stack[left] as unknown as UndoStackItem;
    return { item, update: Y.encodeStateAsUpdate(copy, Y.encodeStateVector(doc)), bound: boundItems(doc, copy), loss: cardLoss(doc, copy, item), detach: detachProblem(doc, copy, item, dir) };
  } finally {
    dry.destroy();
    copy.destroy();
  }
}

function boundItems(doc: Y.Doc, after: Y.Doc): string[] {
  const out: string[] = [];
  const live = root(doc, "artboards");
  for (const [id, m] of root(after, "artboards")) {
    const itemId = m instanceof Y.Map ? m.get("itemId") : undefined;
    const now = live.get(id)?.get("itemId");
    // Only a node that exists now and gets another item back (a replace undone). A restored node keeps the synchronous
    // undo it had: its item was on this canvas when it was deleted.
    if (typeof itemId === "string" && typeof now === "string" && now !== itemId) out.push(itemId);
  }
  return out;
}

/**
 * The library items the next undo (or redo) would bind or unbind when it is a frame membership change, and any item the step
 * binds again on a live node (a replace undone or redone): the host reads them from the server and passes them to
 * `membershipUndoProblem` (review BLOCK 3, W5).
 */
export function undoStepItemIds(doc: Y.Doc, um: Y.UndoManager, dir: "undo" | "redo"): string[] {
  const step = dryStep(doc, um, dir);
  const rec = step?.item.meta.get(META) as MembershipStep[] | undefined;
  // A step that binds an item again on a live node (a replace undone or redone) names it too (review W5).
  const out = new Set<string>(step?.bound ?? []);
  for (const r of rec ?? []) {
    const itemId = get<Json>(doc, "artboards", r.id)?.itemId;
    if (typeof itemId === "string") out.add(itemId);
  }
  return [...out];
}

/**
 * Why the next undo (or redo) would leave an invalid document, or null. It judges the step Yjs will actually take,
 * taken on a copy and checked with the server's own validator (`opts`: pass `resolveItem` for a membership step, so a
 * step that would bind a library item that is gone is refused). For a frame membership step it also names the plain
 * reasons: a layer needs its frame back (present, not a page view, with room); a card needs its section; a peer may
 * have moved the node since.
 */
export function membershipUndoProblem(doc: Y.Doc, um: Y.UndoManager, dir: "undo" | "redo", opts: UpdateCheckOptions = {}): string | null {
  const step = dryStep(doc, um, dir);
  if (!step) return null;
  const rec = step.item.meta.get(META) as MembershipStep[] | undefined;
  const plain = rec?.length ? membershipProblem(doc, rec, dir) : null;
  if (plain) return plain;
  if (step.loss) return `someone else changed this ${step.loss} since, so this step cannot be taken back`;
  if (step.detach) return step.detach;
  // Yjs cannot restore a map value past a peer's concurrent write to the same key: it empties the key instead, and the
  // server rejects that update. Any such step, or one that binds a missing item, is refused here.
  const p = updateProblem(doc, step.update, opts);
  if (!p) return null;
  const why = p.replace(/^[a-z]+\/[^:]+: /, "");
  if (/\bitem\b|cover|binding/.test(why)) return `its library item is gone or changed, so this step cannot be taken back (${why})`;
  if (rec?.length) return "someone else moved it at the same time, so this step cannot be taken back";
  return `this step cannot be taken back: the canvas would not be valid (${why})`;
}

function membershipProblem(doc: Y.Doc, rec: readonly MembershipStep[], dir: "undo" | "redo"): string | null {
  const adding = new Map<string, number>();
  for (const r of rec) {
    const cur = get<Json>(doc, "artboards", r.id);
    if (!cur) continue;
    const want = dir === "undo" ? r.before : r.after;
    const left = dir === "undo" ? r.after : r.before;
    const name = label(cur);
    // A peer moved it since: taking this step back would mix two memberships.
    if (cur.type !== left.type || (cur.parentId ?? null) !== left.parentId) return `${name} was moved by someone else since`;
    if (isNativeNodeType(want.type)) {
      if (!want.parentId || !getFrame(doc, want.parentId)) return `${name}: its frame was deleted, so it stays a card`;
      if (isSitePageView(getFrame(doc, want.parentId))) return `${name}: its frame is now a page view`;
      if (cur.parentId !== want.parentId) adding.set(want.parentId, (adding.get(want.parentId) ?? 0) + 1);
    } else if (want.parentId != null && !root(doc, "sections").has(want.parentId)) return `${name}: its section was deleted`;
  }
  for (const [fid, n] of adding) {
    if (frameChildIds(doc, fid).length + n > FRAME_CHILDREN_MAX) return `the frame is full (${FRAME_CHILDREN_MAX} nodes)`;
  }
  return null;
}
