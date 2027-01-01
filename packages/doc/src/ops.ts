import * as Y from "yjs";
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import {
  CANVAS_CARD_NODE_TYPE, CANVAS_SPEC, CanvasItemNodeSchema, FRAME_CHILDREN_MAX, FRAME_EDGE_MAX,
  GROUP_NAME_MAX, GenPanelStateSchema, LIVE_PANEL_NODE_TYPE, LivePanelNodeSchema, PartSnapshotSchema,
  SHOT_CAPTION_BAND, VIEW_KEY_PATTERN, WORLD_LIMIT, cardSize, isCardRowKey, isNativeNodeType, ITEM_KINDS,
  type CanvasItemNode, type GenPanelState, type ItemKind, type LivePanelNode,
} from "@stash/schema";
import { RESTORE_BASIS_KEY, restoreBasis } from "./exact-writes.ts";
import { slotNodeId, uuidv7 } from "./ids.ts";
import { BEHAVIOUR, type ItemNode, type Section } from "./schema.ts";
import { arts, clampWorld, containerLockProblem, groupAbove, parentIndex, refitAfterStep, refitAutoInPlace, refitGroupsOf, secs } from "./group-bounds.ts";

export type Origin = string | object | null;
export type OpOrigin = "local-user" | "server" | `agent:${string}`;
export const LOCAL = "local-user" as const;
export const SERVER = "server" as const;
const AGENT_RE = /^agent:[A-Za-z0-9._-]{1,64}$/;
export function assertOrigin(o: unknown): asserts o is OpOrigin {
  if (o !== LOCAL && o !== SERVER && !(typeof o === "string" && AGENT_RE.test(o)))
    throw new Error(`invalid origin ${JSON.stringify(o)}: use "local-user", "server" or "agent:<name>"`);
}
export const agentOrigin = (name: string): OpOrigin => { const o = `agent:${name}` as OpOrigin; assertOrigin(o); return o; };
type Entity = Record<string, unknown> & { id: string };
type Json = Record<string, any>;
type MapName = "artboards" | "sections";
export const root = (doc: Y.Doc, name: MapName | "meta") => doc.getMap<any>(name);
export function cardRowMap(row: Record<string, unknown>): Y.Map<unknown> {
  const m = new Y.Map<unknown>();
  for (const k of ["text", "done", "order"] as const) if (row[k] !== undefined) m.set(k, row[k]);
  return m;
}
function put(doc: Y.Doc, name: MapName, e: Entity): void {
  const m = new Y.Map<unknown>(), card = e.type === CANVAS_CARD_NODE_TYPE;
  for (const [k, v] of Object.entries(e)) {
    if (v === undefined) continue;
    m.set(k, card && isCardRowKey(k) && v !== null && typeof v === "object" && !(v instanceof Y.AbstractType) ? cardRowMap(v as Record<string, unknown>) : v);
  }
  root(doc, name).set(e.id, m);
}
export function get<T = Entity>(doc: Y.Doc, name: MapName, id: string): T | undefined {
  const m = root(doc, name).get(id) as Y.Map<unknown> | undefined;
  return m ? (m.toJSON() as T) : undefined;
}
function patch(doc: Y.Doc, name: MapName, id: string, fields: Record<string, unknown>): void {
  const m = root(doc, name).get(id) as Y.Map<unknown> | undefined;
  if (!m) throw new Error(`${name}/${id} not found`);
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) { if (m.has(k)) m.delete(k); }
    else if (m.get(k) !== v) m.set(k, v);
  }
}
const tx = <T>(doc: Y.Doc, origin: OpOrigin, fn: () => T): T => { assertOrigin(origin); let out!: T; doc.transact(() => { out = fn(); }, origin); return out; };
const values = <T = Entity>(doc: Y.Doc, name: MapName): T[] => [...root(doc, name).values()].map((m: Y.Map<unknown>) => m.toJSON() as T);
const touch = (doc: Y.Doc) => { const now = Date.now(), meta = root(doc, "meta"); meta.set("lastModifiedAt", now); meta.set("lastModified", new Date(now).toISOString()); };
const patchTouch = (doc: Y.Doc, name: MapName, id: string, fields: Record<string, unknown>, origin: OpOrigin) => tx(doc, origin, () => { patch(doc, name, id, fields); touch(doc); });
const stamp = (origin: OpOrigin) => (origin.startsWith("agent:") ? { createdBy: origin } : {});
const byOrder = (x: { orderIndex: string; id: string }, y: { orderIndex: string; id: string }) =>
  x.orderIndex < y.orderIndex ? -1 : x.orderIndex > y.orderIndex ? 1 : x.id < y.id ? -1 : 1;
const listByType = <T extends { orderIndex: string; id: string; type?: unknown }>(doc: Y.Doc, type: string): T[] =>
  values<T>(doc, "artboards").filter((n) => n.type === type).sort(byOrder);
const basePlaced = (doc: Y.Doc, o: { id?: string; name: string; parentId?: string | null; left: number; top: number; width: number; height: number }) => ({
  id: o.id ?? uuidv7(), name: o.name, orderIndex: nextOrderIndex(doc), parentId: o.parentId ?? null,
  left: o.left, top: o.top, width: o.width, height: o.height, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false,
});
function writeParent(doc: Y.Doc, id: string, parentId: string | null): void {
  const m = arts(doc).get(id)!;
  m.set("type", m.get("type")); m.set("parentId", parentId);
  if (m.get("orderIndex") !== undefined) m.set("orderIndex", m.get("orderIndex"));
}
/**
 * Set a node's parentId with its type, the membership pair applyMembership also writes, so a concurrent membership
 * change still resolves to one peer's whole membership. Unlike writeParent it leaves orderIndex alone, so a peer's
 * concurrent reorder survives: for a node leaving a group that is deleted, or joining one, where its order is not part
 * of the change.
 */
function writeMembership(doc: Y.Doc, id: string, parentId: string | null): void {
  const m = arts(doc).get(id)!;
  m.set("type", m.get("type")); m.set("parentId", parentId);
}
const orderTarget = (where: "front" | "back" | "forward" | "backward", i: number, len: number) =>
  where === "front" ? len : where === "back" ? 0 : where === "forward" ? Math.min(i + 1, len) : Math.max(i - 1, 0);
export function applyOrder(
  doc: Y.Doc, id: string, origin: OpOrigin, others: { id: string; orderIndex?: string }[], at: number,
  lo: string | null | undefined, hi: string | null | undefined, mapOf: (id: string) => MapName = (x) => nodeMap(doc, x),
): void {
  let key: string | null = null;
  try { key = lo !== undefined && hi !== undefined ? generateKeyBetween(lo, hi) : null; } catch { key = null; }
  tx(doc, origin, () => {
    if (key) patch(doc, mapOf(id), id, { orderIndex: key });
    else {
      const order = [...others.slice(0, at), { id, orderIndex: undefined }, ...others.slice(at)];
      const keys = generateNKeysBetween(null, null, order.length);
      order.forEach((n, k) => { if (n.orderIndex !== keys[k]) patch(doc, mapOf(n.id), n.id, { orderIndex: keys[k]! }); });
    }
    touch(doc);
  });
}
export const docInternals = { tx, patch, patchTouch, stamp, get, put, values, touch, byOrder, listByType, basePlaced, writeParent, writeMembership, orderTarget, applyOrder, placeItemAs };
export function nextOrderIndex(doc: Y.Doc): string {
  const keys = [...values<Entity>(doc, "artboards"), ...values<Entity>(doc, "sections")].map((e) => e.orderIndex as string).filter(Boolean).sort();
  return generateKeyBetween(keys.at(-1) ?? null, null);
}
export function initDoc(doc: Y.Doc, origin: OpOrigin = SERVER): void {
  tx(doc, origin, () => {
    const meta = root(doc, "meta");
    if (meta.get("schemaVersion")) return;
    const now = Date.now(), iso = new Date(now).toISOString();
    meta.set("schemaVersion", 1); meta.set("createdAt", iso); meta.set("lastModified", iso); meta.set("lastModifiedAt", now);
  });
}
const nodeMap = (doc: Y.Doc, id: string): MapName => (secs(doc).has(id) ? "sections" : "artboards");
const finite = (v: number, what: string) => {
  if (!Number.isFinite(v)) throw new Error(`${what} must be a finite number`);
  if (Math.abs(v) > WORLD_LIMIT) throw new Error(`${what} must be within ±${WORLD_LIMIT}`);
  return v;
};
const AGENT_KEYS = ["createdBy", "itemBy", "genJobId", "genStatus", "genError"] as const;
const withoutAgentKeys = <T extends Record<string, unknown>>(n: T): T => { for (const k of AGENT_KEYS) delete n[k]; return n; };

export interface PlaceItemInput {
  itemId: string; itemKind: ItemKind; part?: string | null; x: number; y: number;
  width?: number; height?: number; display?: "card" | "sheet"; parentId?: string | null;
  name?: string; cache?: Partial<CanvasItemNode["cache"]>; parts?: string[];
}
const PART_RE = /^[A-Za-z][A-Za-z0-9-]*(\[\d+\])?$/;
export const cleanParts = (parts: unknown): string[] =>
  Array.isArray(parts) ? [...new Set(parts.filter((p): p is string => typeof p === "string" && PART_RE.test(p)))] : [];
export const placeItem = (doc: Y.Doc, input: PlaceItemInput, origin: OpOrigin): string => placeItemAs(doc, uuidv7(), input, origin);
function placeItemAs(doc: Y.Doc, id: string, input: PlaceItemInput, origin: OpOrigin): string {
  if (!input.itemId) throw new Error("placeItem: itemId is required");
  const spec = CANVAS_SPEC[input.itemKind];
  if (!spec) throw new Error(`placeItem: unknown item kind ${JSON.stringify(input.itemKind)}`);
  if (input.part != null && !PART_RE.test(input.part)) throw new Error(`placeItem: bad part ${JSON.stringify(input.part)}`);
  const { width, height } = placedSize(input);
  return tx(doc, origin, () => {
    if (input.parentId && !hasNode(doc, input.parentId)) throw new Error(`placeItem: parent ${input.parentId} not found`);
    if (input.parentId && isMakerParent(doc, input.parentId)) throw new Error("placeItem: an item cannot go inside a frame; add a layer instead");
    const parentType = input.parentId ? arts(doc).get(input.parentId)?.get("type") : undefined;
    if (parentType !== undefined && parentType !== "item") throw new Error("placeItem: an item's parent must be a section or an item");
    const title = input.cache?.title ?? input.name ?? input.itemId;
    const node: ItemNode = {
      ...basePlaced(doc, { id, name: input.name ?? title, parentId: input.parentId ?? null, left: finite(input.x, "x"), top: finite(input.y, "y"), width, height }),
      type: "item", itemId: input.itemId, itemKind: input.itemKind, part: input.part ?? null, display: input.display ?? spec.defaultDisplay,
      cache: { title, cover: input.cache?.cover ?? null, width: input.cache?.width && input.cache.width > 0 ? input.cache.width : width, height: input.cache?.height && input.cache.height > 0 ? input.cache.height : height, ...(input.cache?.colors ? { colors: [...input.cache.colors] } : {}) },
      subdocGuid: null, embedded: null, detachedFrom: null, parts: cleanParts(input.parts),
    };
    CanvasItemNodeSchema.parse(node);
    put(doc, "artboards", node as unknown as Entity);
    touch(doc);
    return node.id;
  });
}
function itemNode(doc: Y.Doc, id: string): ItemNode {
  const n = get<ItemNode>(doc, "artboards", id);
  if (!n || n.type !== "item") throw new Error(`item node ${id} not found`);
  return n;
}
export const partsOf = (doc: Y.Doc, id: string): ItemNode[] =>
  values<ItemNode>(doc, "artboards").filter((n) => n.type === "item" && n.parentId === id && n.part != null && !n.detachedFrom).sort(byOrder);
/** Every part attached to an item and, level by level, the parts attached to those parts (a part can hold parts of its own item). */
export function attachedPartIds(doc: Y.Doc, id: string, index?: Map<string, string[]>): string[] {
  const out: string[] = [], seen = new Set([id]), queue = [id];
  while (queue.length) {
    const cur = queue.shift()!;
    const kids = index
      ? (index.get(cur) ?? [])
          .map((cid) => get<ItemNode>(doc, "artboards", cid))
          .filter((n): n is ItemNode => !!n && n.type === "item" && n.parentId === cur && n.part != null && !n.detachedFrom)
          .sort(byOrder)
      : partsOf(doc, cur);
    for (const p of kids) if (!seen.has(p.id)) { seen.add(p.id); out.push(p.id); queue.push(p.id); }
  }
  return out;
}
export const FRAME_DUPLICATE_GAP = 80;
const isNative = (n: Record<string, unknown> | undefined) => !!n && isNativeNodeType(n.type);
export const isSitePageView = (frame: { readonly makeType?: unknown; readonly sitePage?: unknown; readonly [k: string]: unknown } | null | undefined): boolean =>
  !!frame && frame.makeType === "site" && typeof frame.sitePage === "string";
const isMakerParent = (doc: Y.Doc, id: string): boolean => arts(doc).get(id)?.get("type") === "frame";
export const frameChildIds = (doc: Y.Doc, frameId: string): string[] =>
  values<Entity>(doc, "artboards").filter((n) => n.parentId === frameId && isNative(n)).sort(byOrder as (a: Entity, b: Entity) => number).map((n) => n.id);
function childrenOf(doc: Y.Doc, id: string, index: Map<string, string[]>): string[] {
  const kids = index.get(id) ?? [];
  return secs(doc).has(id) ? kids : kids.filter((c) => { const m = arts(doc).get(c); return !(m?.get("type") === "item" && m.get("detachedFrom")); });
}
function validateView(kind: ItemKind, view: Record<string, unknown>): void {
  const allowed = CANVAS_SPEC[kind]?.viewKeys ?? [], keys = Object.keys(view);
  if (!keys.length) throw new Error("setView: empty view patch");
  for (const k of keys) {
    if (!VIEW_KEY_PATTERN.test(k)) throw new Error(`setView: ${k} is not a view key (view<Name>)`);
    if (!allowed.includes(k)) throw new Error(`setView: ${k} is not allowed for ${kind} (allowed: ${allowed.join(", ") || "none"})`);
    const v = view[k];
    if (v === undefined) continue;
    if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") throw new Error(`setView: ${k} is not JSON`);
    if (typeof v === "number" && !Number.isFinite(v)) throw new Error(`setView: ${k} must be finite`);
    if (v !== null && typeof v === "object") try { JSON.stringify(v); } catch { throw new Error(`setView: ${k} is not JSON`); }
  }
}
export function setView(doc: Y.Doc, id: string, view: Record<`view${string}`, unknown>, origin: OpOrigin): void {
  assertOrigin(origin);
  validateView(itemNode(doc, id).itemKind, view);
  const clean = Object.fromEntries(Object.entries(view).map(([k, v]) => [k, v !== null && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v]));
  patchTouch(doc, "artboards", id, clean, origin);
}
const SHEET_MIN_WIDTH = 480;
export function setDisplay(doc: Y.Doc, id: string, display: "card" | "sheet", origin: OpOrigin): void {
  if (display !== "card" && display !== "sheet") throw new Error(`setDisplay: bad display ${JSON.stringify(display)}`);
  assertOrigin(origin);
  const n = itemNode(doc, id);
  if (n.locked) throw new Error(`${id} is locked`);
  tx(doc, origin, () => {
    if (n.display === display) return;
    let { width, height } = n;
    if (display === "sheet" && width < SHEET_MIN_WIDTH) { height = Math.round(height * (SHEET_MIN_WIDTH / width)); width = SHEET_MIN_WIDTH; }
    else if (display === "card") ({ cardWidth: width, cardHeight: height } = cardSize(n.cache.width, n.cache.height));
    patch(doc, "artboards", id, { display, width, height });
    refitGroupsOf(doc, [id]);
    touch(doc);
  });
}
export function setItemParts(doc: Y.Doc, id: string, parts: string[], origin: OpOrigin): void {
  assertOrigin(origin);
  itemNode(doc, id);
  const clean = cleanParts(parts);
  tx(doc, origin, () => {
    const m = arts(doc).get(id)!;
    if (JSON.stringify(m.get("parts") ?? []) === JSON.stringify(clean)) return;
    m.set("parts", clean); touch(doc);
  });
}
export type PartRatios = Readonly<Record<string, number>>;
const ASSET_SIDE = 240;
export const partBase = (part: string) => part.replace(/\[\d+\]$/, "");
export function partSize(part: string, ratio?: number): { width: number; height: number } {
  const base = partBase(part);
  if (base === "assets" && ratio && Number.isFinite(ratio) && ratio > 0) {
    const r = Math.min(4, Math.max(0.25, ratio));
    return r >= 1 ? { width: ASSET_SIDE, height: Math.round(ASSET_SIDE / r) } : { width: Math.round(ASSET_SIDE * r), height: ASSET_SIDE };
  }
  if (base === "palette" || base === "swatches") return { width: 320, height: 120 };
  if (base === "prompt" || base === "text" || base === "body") return { width: 320, height: 200 };
  return base === "typefaces" ? { width: 240, height: 160 } : { width: 200, height: 200 };
}
const partLabel = (part: string) => part.replace(/\[(\d+)\]$/, (_, i: string) => ` ${Number(i) + 1}`);
/** Why a node cannot be split into its parts, or null when it can. */
export function explodeProblem(n: { type?: unknown; itemKind?: unknown; part?: unknown; parts?: unknown }): string | null {
  if (n.type !== "item") return "only an item's card has parts";
  if (n.part != null) return "it is already one part of its item";
  if (!CANVAS_SPEC[n.itemKind as ItemKind]?.explodable) return `${ITEM_KINDS.includes(n.itemKind as ItemKind) ? `${n.itemKind as ItemKind} cards` : "cards of this kind"} do not split into parts, only ${ITEM_KINDS.filter((k) => CANVAS_SPEC[k].explodable).join(", ")} cards do`;
  return cleanParts(n.parts).length ? null : "it has no parts loaded on the canvas";
}
export function explode(doc: Y.Doc, id: string, origin: OpOrigin, ratios?: PartRatios): string[] {
  assertOrigin(origin);
  const n = itemNode(doc, id), problem = explodeProblem(n), parts = cleanParts(n.parts);
  if (problem) throw new Error(`explode: ${id}: ${problem}`);
  return tx(doc, origin, () => {
    const existing = partsOf(doc, id);
    if (existing.length) return existing.map((p) => p.id);
    const gap = BEHAVIOUR.explodeGap, cols = Math.ceil(Math.sqrt(parts.length)), sizes = parts.map((p) => partSize(p, ratios?.[p]));
    const cellW = Math.max(...sizes.map((s) => s.width)), cellH = Math.max(...sizes.map((s) => s.height));
    const x0 = n.left + (n.width * n.scaleX) / 2 + gap * 2, y0 = n.top - (n.height * n.scaleY) / 2;
    const out = parts.map((part, i) => {
      const s = sizes[i]!, slot = slotNodeId(id, `part:${part}`);
      const child: ItemNode = {
        ...basePlaced(doc, { id: arts(doc).has(slot) ? uuidv7() : slot, name: `${n.name} · ${partLabel(part)}`, parentId: id, left: x0 + (i % cols) * (cellW + gap) + s.width / 2, top: y0 + Math.floor(i / cols) * (cellH + gap) + s.height / 2, width: s.width, height: s.height }),
        type: "item", itemId: n.itemId, itemKind: n.itemKind, part, display: "card",
        cache: { title: `${n.cache.title} · ${partLabel(part)}`, cover: null, width: s.width, height: s.height, ...(n.cache.colors ? { colors: [...n.cache.colors] } : {}) },
        subdocGuid: null, embedded: null, detachedFrom: null, ...stamp(origin),
      };
      CanvasItemNodeSchema.parse(child);
      put(doc, "artboards", child as unknown as Entity);
      return child.id;
    });
    refitGroupsOf(doc, [id]); touch(doc);
    return out;
  });
}
export const DETACH_META = "stash:detach";
export interface DetachRecord { partId: string; copyId: string; sourceId: string; part: string }
export function detach(doc: Y.Doc, id: string, origin: OpOrigin, embedded?: Record<string, unknown> | null): string {
  assertOrigin(origin);
  const n = itemNode(doc, id);
  if (n.part == null) throw new Error(`detach: ${id} is not a part node`);
  if (n.detachedFrom) throw new Error(`detach: ${id} is already detached from ${n.detachedFrom}`);
  const allowed = CANVAS_SPEC[n.itemKind].detachable;
  if (!allowed.includes(partBase(n.part))) throw new Error(`detach: part ${n.part} of ${n.itemKind} is not detachable (allowed: ${allowed.join(", ") || "none"})`);
  const parent = n.parentId ? get<ItemNode>(doc, "artboards", n.parentId) : undefined;
  if (!parent || parent.type !== "item") throw new Error(`detach: ${id} has no source item node`);
  const copy = embedded == null ? null : (PartSnapshotSchema.parse(JSON.parse(JSON.stringify(embedded))) as Record<string, unknown>);
  const nodes = arts(doc), src = (nodes.get(id) as unknown as { _item?: { id: { client: number; clock: number } } | null })._item?.id;
  const slot = src ? `detached:${src.client}:${src.clock}` : "detached";
  let k = 0; while (nodes.has(slotNodeId(id, slot, k))) k++;
  return tx(doc, origin, () => {
    const out = { ...(get<Entity>(doc, "artboards", id) as Entity), id: slotNodeId(id, slot, k), detachedFrom: parent.id, parentId: null, embedded: copy } as Entity;
    nodes.delete(id); put(doc, "artboards", out); touch(doc);
    const t = (doc as unknown as { _transaction: Y.Transaction | null })._transaction;
    t?.meta.set(DETACH_META, [...((t.meta.get(DETACH_META) as DetachRecord[] | undefined) ?? []), { partId: id, copyId: out.id, sourceId: parent.id, part: n.part! }]);
    return out.id;
  });
}
export const listItemNodes = (doc: Y.Doc): CanvasItemNode[] => listByType<ItemNode>(doc, "item");

export function groupName(name: unknown): string {
  const n = typeof name === "string" ? name.trim() : "";
  if (!n) throw new Error("a group name cannot be empty");
  if (n.length > GROUP_NAME_MAX) throw new Error(`a group name is at most ${GROUP_NAME_MAX} characters`);
  return n;
}
export function createSection(doc: Y.Doc, o: { left: number; top: number; width?: number; height?: number; name?: string }, origin: OpOrigin): string {
  return tx(doc, origin, () => {
    const s: Section = { ...basePlaced(doc, { name: groupName(o.name ?? "Section"), left: o.left, top: o.top, width: o.width ?? BEHAVIOUR.sectionSize.width, height: o.height ?? BEHAVIOUR.sectionSize.height }), type: "section", sectionType: "default", autoFitEnabled: false };
    put(doc, "sections", s as unknown as Entity); touch(doc);
    return s.id;
  });
}
export function moveBy(doc: Y.Doc, ids: string[], dx: number, dy: number, origin: OpOrigin): void {
  finite(dx, "dx"); finite(dy, "dy");
  tx(doc, origin, () => {
    const seen = new Set<string>(), index = parentIndex(doc);
    const visit = (id: string, inFrame = false) => {
      if (seen.has(id)) return;
      const name = nodeMap(doc, id), e = get<Entity>(doc, name, id);
      if (!e || (e.locked && !(inFrame && isNative(e)))) return;
      seen.add(id);
      patch(doc, name, id, { left: clampWorld((e.left as number) + dx), top: clampWorld((e.top as number) + dy) });
      for (const c of childrenOf(doc, id, index)) visit(c, e.type === "frame");
    };
    for (const id of ids) visit(id);
    refitGroupsOf(doc, [...seen].filter((id) => !secs(doc).has(id)));
    touch(doc);
  });
}
export function setBounds(doc: Y.Doc, id: string, b: Partial<{ left: number; top: number; width: number; height: number }>, origin: OpOrigin): void {
  const name = nodeMap(doc, id), e = get<Entity>(doc, name, id);
  if (e?.locked) return;
  tx(doc, origin, () => {
    const fields: Record<string, unknown> = Object.fromEntries(Object.entries(b).filter(([, v]) => Number.isFinite(v)));
    const maxEdge = e?.type === "frame" ? FRAME_EDGE_MAX : WORLD_LIMIT;
    // frames and their layers may be thinner than a card: a rule is 2 high, and moving it must not thicken it
    const minEdge = e?.type === "frame" || isNativeNodeType(e?.type) ? 1 : BEHAVIOUR.minNodeEdge;
    for (const k of ["width", "height"] as const) if (fields[k] !== undefined) fields[k] = Math.min(maxEdge, Math.max(minEdge, fields[k] as number));
    for (const k of ["left", "top"] as const) if (fields[k] !== undefined) fields[k] = clampWorld(fields[k] as number);
    if (e?.type === "frame" && ((fields.width !== undefined && fields.width !== e.width) || (fields.height !== undefined && fields.height !== e.height))) fields.presetId = "custom";
    patch(doc, name, id, fields);
    if (name === "artboards") refitGroupsOf(doc, [id]);
    touch(doc);
  });
}
export function resizeNode(doc: Y.Doc, id: string, width: number, height: number, origin: OpOrigin): void {
  finite(width, "width"); finite(height, "height");
  if (width <= 0 || height <= 0) throw new Error("resizeNode: width and height must be positive");
  assertOrigin(origin);
  const e = get<Entity>(doc, nodeMap(doc, id), id);
  if (!e) throw new Error(`node ${id} not found`);
  if (!e.locked) setBounds(doc, id, { width, height }, origin);
}
export interface NodeTransformPatch { angle?: number; scaleX?: number; scaleY?: number }
const SCALE_LIMIT = 1e4;
export function setNodeTransform(doc: Y.Doc, id: string, transform: NodeTransformPatch, origin: OpOrigin): void {
  const fields: Record<string, unknown> = {};
  if (transform.angle !== undefined) {
    if (!Number.isFinite(transform.angle)) throw new Error("setNodeTransform: angle must be a finite number");
    fields.angle = transform.angle;
  }
  for (const k of ["scaleX", "scaleY"] as const) {
    const v = transform[k];
    if (v !== undefined) {
      if (!Number.isFinite(v) || Math.abs(v) > SCALE_LIMIT) throw new Error(`setNodeTransform: ${k} must be a finite number within ±${SCALE_LIMIT}`);
      fields[k] = v;
    }
  }
  assertOrigin(origin);
  const name = nodeMap(doc, id), e = get<Entity>(doc, name, id);
  if (!e) throw new Error(`node ${id} not found`);
  if (e.locked || !Object.keys(fields).length) return;
  tx(doc, origin, () => {
    patch(doc, name, id, fields);
    if (name === "artboards") refitGroupsOf(doc, [id]);
    touch(doc);
  });
}
export function rename(doc: Y.Doc, id: string, name: string, origin: OpOrigin): void {
  if (typeof name !== "string" || name.length > GROUP_NAME_MAX) throw new Error(`rename: a name is at most ${GROUP_NAME_MAX} characters`);
  patchTouch(doc, nodeMap(doc, id), id, { name }, origin);
}
const patchFlag = (doc: Y.Doc, ids: string[], fields: Record<string, boolean>, origin: OpOrigin) =>
  tx(doc, origin, () => { for (const id of ids) patch(doc, nodeMap(doc, id), id, fields); touch(doc); });
export const setVisible = (doc: Y.Doc, ids: string[], visible: boolean, origin: OpOrigin): void => patchFlag(doc, ids, { visible }, origin);
export const setLocked = (doc: Y.Doc, ids: string[], locked: boolean, origin: OpOrigin): void => patchFlag(doc, ids, { locked }, origin);
/** The first locked part attached to an item, at any depth (see attachedPartIds), or null. */
export const lockedPartOf = (doc: Y.Doc, id: string): ItemNode | null => {
  if (get<ItemNode>(doc, "artboards", id)?.type !== "item") return null;
  for (const p of attachedPartIds(doc, id)) { const n = get<ItemNode>(doc, "artboards", p); if (n?.locked) return n; }
  return null;
};
/** What remove() deletes along with a node: an item's attached parts at any depth and a frame's layers. A group only lets its members go. */
export const removalCascade = (doc: Y.Doc, id: string): string[] =>
  secs(doc).has(id) || !arts(doc).has(id) ? [] : [...attachedPartIds(doc, id), ...(isMakerParent(doc, id) ? frameChildIds(doc, id) : [])];
export function remove(doc: Y.Doc, ids: string[], origin: OpOrigin): void {
  tx(doc, origin, () => {
    const left = new Set(ids.map((id) => groupAbove(doc, id)).filter((g): g is string => g !== null));
    // Every decision is made on the canvas as it was before this call, so the order of `ids` never changes what
    // goes: a listed part whose item comes first in the list still takes the parts attached to it.
    const groups = new Set<string>(), drop = new Set<string>();
    for (const id of ids) {
      if (get<Json>(doc, "artboards", id)?.locked === true || get<Json>(doc, "sections", id)?.locked === true || lockedPartOf(doc, id)) continue;
      if (secs(doc).has(id)) { groups.add(id); continue; }
      if (!arts(doc).has(id)) continue;
      for (const c of removalCascade(doc, id)) drop.add(c);
      drop.add(id);
    }
    for (const g of groups) {
      secs(doc).delete(g);
      for (const a of values<Entity>(doc, "artboards").filter((a) => a.parentId === g && !drop.has(a.id))) writeMembership(doc, a.id, null);
    }
    for (const id of drop) arts(doc).delete(id);
    refitAutoInPlace(doc, [...left].filter((g) => secs(doc).has(g)));
    touch(doc);
  });
}
export function setParent(doc: Y.Doc, ids: string[], parentId: string | null, origin: OpOrigin): string[] {
  const toFrame = parentId !== null && isMakerParent(doc, parentId);
  if (parentId !== null && !toFrame && !secs(doc).has(parentId)) throw new Error(`parent ${parentId} is not a section or a frame`);
  for (const id of ids) {
    if (secs(doc).has(id)) throw new Error(`${id} is a section; sections cannot have a parent`);
    if (!arts(doc).has(id)) throw new Error(`node ${id} not found`);
    const native = isNative(get<Entity>(doc, "artboards", id));
    if (native !== toFrame) throw new Error(native ? `${id} is a frame layer; its parent must be a frame` : `${id} cannot go inside a frame`);
  }
  if (toFrame && isSitePageView(get<Json>(doc, "artboards", parentId!))) throw new Error(`frame ${parentId} is a page view; it takes no layers`);
  return tx(doc, origin, () => {
    const changed = ids.filter((id) => (get<Entity>(doc, "artboards", id)!.parentId ?? null) !== parentId);
    for (const id of changed) writeParent(doc, id, parentId);
    if (changed.length) touch(doc);
    return changed;
  });
}

const clampFrameCopy = (doc: Y.Doc, src: Json, copy: Json, dx: number, dy: number) => {
  let minL = src.left as number, maxL = src.left as number, minT = src.top as number, maxT = src.top as number;
  for (const cid of frameChildIds(doc, src.id)) {
    const c = get<Json>(doc, "artboards", cid);
    if (c) { minL = Math.min(minL, c.left); maxL = Math.max(maxL, c.left); minT = Math.min(minT, c.top); maxT = Math.max(maxT, c.top); }
  }
  const sh = {
    dx: Math.max(-WORLD_LIMIT - minL, Math.min(dx, WORLD_LIMIT - maxL)),
    dy: Math.max(-WORLD_LIMIT - minT, Math.min(dy, WORLD_LIMIT - maxT)),
  };
  copy.makeId = null; delete copy.sitePage; copy.left = src.left + sh.dx; copy.top = src.top + sh.dy;
  return sh;
};
function copyLayers(doc: Y.Doc, from: string, to: string, dx: number, dy: number, origin?: OpOrigin): void {
  const stamped = origin ? stamp(origin) : {};
  for (const cid of frameChildIds(doc, from)) {
    const c = get<Json>(doc, "artboards", cid)!;
    put(doc, "artboards", { ...withoutAgentKeys({ ...c, id: uuidv7(), parentId: to, orderIndex: nextOrderIndex(doc), left: clampWorld(c.left + dx), top: clampWorld(c.top + dy) }), ...stamped } as Entity);
  }
}
/** A node a duplicate left out: its picture is not there yet (or never came), or its frame has no room for another layer. */
export interface SkippedCopy { id: string; why: "unfinished" | "generation_failed" | "frame_full" }
const unfinished = (n: Json): SkippedCopy["why"] => (n.genStatus === "failure" ? "generation_failed" : "unfinished");
function duplicateInternal(doc: Y.Doc, ids: string[], origin: OpOrigin, dx: number, dy: number, customOffset: boolean, skipped: SkippedCopy[] = []): string[] {
  const wanted = new Set(ids);
  return tx(doc, origin, () => {
    const index = parentIndex(doc), groups = new Set([...wanted].filter((id) => secs(doc).has(id)));
    const brought = [...groups].flatMap((sid) => (index.get(sid) ?? []).flatMap((m) => [m, ...(isMakerParent(doc, m) ? frameChildIds(doc, m) : [])]));
    for (const id of [...wanted, ...brought]) if (root(doc, nodeMap(doc, id)).get(id)?.get("subdocGuid") != null) throw new Error("Cannot duplicate a selection containing a legacy body");
    const out: string[] = [], refit = new Set<string>(), stamped = stamp(origin);
    const parentOf = (pid: unknown) => (typeof pid === "string" ? arts(doc).get(pid)?.get("parentId") : undefined);
    const comesAlong = (e: Json) => typeof e.parentId === "string" && ((isNative(e) && (wanted.has(e.parentId) || groups.has(parentOf(e.parentId) as string))) || groups.has(e.parentId));
    for (const id of ids) {
      const e = get<Json>(doc, nodeMap(doc, id), id);
      if (!e || comesAlong(e) || (e.type === "item" && e.part != null && !e.detachedFrom)) continue;
      const lock = containerLockProblem(doc, e.parentId);
      if (lock) throw new Error(`Cannot duplicate ${id}: ${lock}`);
    }
    for (const id of ids) {
      const mapName = nodeMap(doc, id), e = get<Json>(doc, mapName, id);
      if (!e || comesAlong(e)) continue;
      if (e.genJobId != null) { skipped.push({ id, why: unfinished(e) }); continue; }
      if (isNative(e) && typeof e.parentId === "string" && frameChildIds(doc, e.parentId).length >= FRAME_CHILDREN_MAX) { skipped.push({ id, why: "frame_full" }); continue; }
      const copy: Json = { ...e, id: uuidv7(), name: `${String(e.name).slice(0, 193)} (copy)`, orderIndex: nextOrderIndex(doc), left: clampWorld(e.left + dx), top: clampWorld(e.top + dy) };
      if (copy.type === "item" && copy.part != null && copy.parentId && !copy.detachedFrom) copy.parentId = null;
      const frameShift = copy.type === "frame"
        ? clampFrameCopy(doc, e, copy, customOffset ? dx : e.width + FRAME_DUPLICATE_GAP, customOffset ? dy : 0)
        : null;
      put(doc, mapName, { ...withoutAgentKeys(copy), ...stamped } as Entity);
      out.push(copy.id as string);
      if (typeof copy.parentId === "string" && secs(doc).has(copy.parentId)) refit.add(copy.parentId);
      if (frameShift) copyLayers(doc, id, copy.id, frameShift.dx, frameShift.dy, origin);
      if (mapName === "sections") {
        const members = (index.get(id) ?? []).map((m) => get<Json>(doc, "artboards", m)!)
          .filter((m) => m.genJobId == null || (skipped.push({ id: m.id, why: unfinished(m) }), false)).sort(byOrder as (a: Json, b: Json) => number);
        const renamed = new Map<string, string>(), copies: Json[] = [], shifts = new Map<string, { dx: number; dy: number }>();
        let key: string | null = null;
        const nextKey = () => (key = key === null ? nextOrderIndex(doc) : generateKeyBetween(key, null));
        const shifted = (n: Json, parentId: string): Json => ({ ...n, id: uuidv7(), parentId, orderIndex: nextKey(), left: clampWorld(n.left + dx), top: clampWorld(n.top + dy) });
        for (const m of members) {
          const mc = shifted(m, copy.id as string);
          renamed.set(m.id, mc.id);
          if (mc.type === "frame") shifts.set(m.id, clampFrameCopy(doc, m, mc, dx, dy));
          copies.push(mc);
          if (mc.type === "item") for (const pid of attachedPartIds(doc, m.id, index)) {
            const p = get<Json>(doc, "artboards", pid);
            if (!p) continue;
            const pc = shifted(p, renamed.get(p.parentId as string) ?? mc.id);
            renamed.set(p.id, pc.id);
            copies.push(pc);
          }
        }
        for (const mc of copies) {
          if (Array.isArray(mc.targetIds)) mc.targetIds = mc.targetIds.map((t: string) => renamed.get(t) ?? t);
          put(doc, "artboards", { ...withoutAgentKeys(mc), ...stamped } as Entity);
        }
        for (const [mid, sh] of shifts) copyLayers(doc, mid, renamed.get(mid)!, sh.dx, sh.dy, origin);
        refit.add(copy.id as string);
      }
    }
    if (refit.size) refitAutoInPlace(doc, refit);
    if (out.length) touch(doc);
    return out;
  });
}
export function duplicate(doc: Y.Doc, ids: string[], origin: OpOrigin): string[] {
  return duplicateInternal(doc, ids, origin, BEHAVIOUR.duplicateOffset, BEHAVIOUR.duplicateOffset, false);
}
/** Returns the new top-level ids. Nodes it could not copy are added to `skipped`. */
export function duplicateNodes(doc: Y.Doc, ids: string[], origin: OpOrigin, dx = 40, dy = 40, skipped: SkippedCopy[] = []): string[] {
  finite(dx, "dx"); finite(dy, "dy");
  return duplicateInternal(doc, ids, origin, dx, dy, true, skipped);
}
export interface NodeSnapshot {
  id: string;
  map: "artboards" | "sections";
  data: Record<string, unknown>;
}
export function getNodeSnapshots(doc: Y.Doc, ids: readonly string[]): NodeSnapshot[] {
  const out: NodeSnapshot[] = [];
  for (const id of new Set(ids)) {
    const map: MapName | null = secs(doc).has(id) ? "sections" : arts(doc).has(id) ? "artboards" : null;
    if (!map) continue;
    const data = get<Record<string, unknown>>(doc, map, id);
    if (data) out.push({ id, map, data: JSON.parse(JSON.stringify(data)) as Record<string, unknown> });
  }
  return out;
}
const snapshotOrder = (s: NodeSnapshot): number =>
  s.map === "sections" ? 0 : !isNativeNodeType(s.data.type) && s.data.part == null ? 1 : 2;
export function restoreNodeSnapshots(doc: Y.Doc, snapshots: readonly NodeSnapshot[], origin: OpOrigin): string[] {
  assertOrigin(origin);
  if (!snapshots.length) return [];
  const ordered = [...snapshots].sort((a, b) => snapshotOrder(a) - snapshotOrder(b));
  return tx(doc, origin, () => {
    const restored: string[] = [], refitIds: string[] = [];
    for (const snap of ordered) {
      if (!snap || typeof snap.id !== "string" || (snap.map !== "artboards" && snap.map !== "sections") || !snap.data || typeof snap.data !== "object") {
        throw new Error("restoreNodeSnapshots: invalid snapshot entry");
      }
      const cloned = JSON.parse(JSON.stringify(snap.data)) as Entity;
      cloned.id = snap.id;
      const container = root(doc, snap.map), existing = container.get(snap.id) as Y.Map<unknown> | undefined;
      if (existing instanceof Y.Map) {
        const card = cloned.type === CANVAS_CARD_NODE_TYPE;
        for (const k of [...existing.keys()]) if (!(k in cloned) || cloned[k] === undefined) existing.delete(k);
        for (const [k, v] of Object.entries(cloned)) {
          if (v === undefined) continue;
          if (card && isCardRowKey(k) && v !== null && typeof v === "object") {
            const cur = existing.get(k);
            if (!(cur instanceof Y.Map) || JSON.stringify(cur.toJSON()) !== JSON.stringify(v)) existing.set(k, cardRowMap(v as Record<string, unknown>));
          } else if (!existing.has(k) || JSON.stringify(existing.get(k)) !== JSON.stringify(v)) {
            existing.set(k, v);
          }
        }
      } else {
        put(doc, snap.map, cloned);
      }
      restored.push(snap.id);
      if (snap.map === "artboards") refitIds.push(snap.id);
    }
    if (refitIds.length) refitGroupsOf(doc, refitIds);
    touch(doc);
    return restored;
  });
}
const stackBand = (n: TopNode): string | null =>
  n.kind === "section" ? "section" : ((t) => (t === "item" || t === "frame" || t === LIVE_PANEL_NODE_TYPE || t === CANVAS_CARD_NODE_TYPE ? String(t) : null))((n as { type?: unknown }).type);
export function reorder(doc: Y.Doc, id: string, where: "front" | "back" | "forward" | "backward", origin: OpOrigin): void {
  const all = topLevel(doc), me = all.find((n) => n.id === id);
  if (!me) return;
  const band = stackBand(me);
  if (!band) throw new Error(`${id} is a frame layer; reorder it within its frame`);
  if (me.locked) throw new Error(`${id} is locked`);
  const stack = all.filter((n) => stackBand(n) === band), i = stack.indexOf(me), rest = stack.filter((n) => n !== me);
  const target = orderTarget(where, i, rest.length);
  if (target === i || !rest.length) return;
  const others = all.filter((n) => n !== me), at = target < rest.length ? others.indexOf(rest[target]!) : others.indexOf(rest[target - 1]!) + 1;
  const keyOf = (n: TopNode | undefined) => (n === undefined ? null : typeof n.orderIndex === "string" && n.orderIndex ? n.orderIndex : undefined);
  applyOrder(doc, id, origin, others, at, keyOf(others[at - 1]), keyOf(others[at]));
}

export type TopNode = (ItemNode | Section) & { kind: "item" | "section" };
export const topLevel = (doc: Y.Doc): TopNode[] => [
  ...values<ItemNode>(doc, "artboards").map((a) => ({ ...a, kind: "item" }) as TopNode),
  ...values<Section>(doc, "sections").map((s) => ({ ...s, kind: "section" }) as TopNode),
].sort(byOrder);
export const snapshot = (doc: Y.Doc): Record<string, unknown> => ({
  meta: root(doc, "meta").toJSON(), artboards: arts(doc).toJSON(), sections: secs(doc).toJSON(),
});
type Box = { left: number; top: number; width: number; height: number };
export type Direction = "right" | "left" | "bottom" | "top";
export const PLACEMENT_GAP = 20;
// A frame's title is drawn above it at a fixed 18px on screen (maker-canvas FrameLayer), so it takes 18 / zoom world
// units there: this much keeps it readable down to 12.5% zoom.
export const FRAME_LABEL_CLEARANCE = 144;
const PLACEMENT_LINES = 64;
const hits = (a: Box, b: Box, g: number) =>
  b.left < a.left + a.width + g && b.left + b.width > a.left - g && b.top < a.top + a.height + g && b.top + b.height > a.top - g;
export function obstacles(doc: Y.Doc, exclude: string[] = []): (Box & { id: string })[] {
  return [...values<Json>(doc, "artboards"), ...values<Json>(doc, "sections")].filter((n) => !exclude.includes(n.id)).map((n) => {
    const w = n.width * (n.scaleX ?? 1), h = n.height * (n.scaleY ?? 1);
    return { id: n.id as string, left: n.left - w / 2, top: n.top - h / 2, width: w, height: h };
  });
}
export function findPlacement(doc: Y.Doc, o: { start: { x: number; y: number }; width: number; height: number; direction?: Direction; exclude?: string[]; gap?: number }): { x: number; y: number } {
  const dir = o.direction ?? "bottom", gap = o.gap ?? PLACEMENT_GAP, c: Box = { left: o.start.x, top: o.start.y, width: o.width, height: o.height };
  const key = (b: Box) => (dir === "right" ? b.left : dir === "left" ? -b.left : dir === "bottom" ? b.top : -b.top);
  let obs = obstacles(doc, o.exclude)
    .filter((b) => dir === "right" ? b.left + b.width >= c.left : dir === "left" ? b.left <= c.left + c.width : dir === "bottom" ? b.top + b.height >= c.top : b.top <= c.top + c.height)
    .sort((a, b) => key(a) - key(b));
  for (let i = 0; i < 100; i++) {
    const f = obs.findIndex((b) => hits({ left: c.left + c.width / 4, top: c.top + c.height / 4, width: c.width / 2, height: c.height / 2 }, b, gap));
    if (f === -1) break;
    const b = obs[f]!;
    if (dir === "right") c.left = b.left + b.width + gap;
    else if (dir === "left") c.left = b.left - c.width - gap;
    else if (dir === "bottom") c.top = b.top + b.height + gap;
    else c.top = b.top - c.height - gap;
    obs = obs.slice(f + 1);
  }
  return { x: c.left, y: c.top };
}
export function placedSize(input: Pick<PlaceItemInput, "width" | "height" | "cache" | "display">): { width: number; height: number } {
  const card = cardSize(input.cache?.width ?? null, input.cache?.height ?? null);
  const width = Math.max(BEHAVIOUR.minNodeEdge, finite(input.width ?? card.cardWidth, "width"));
  const height = Math.max(BEHAVIOUR.minNodeEdge, finite(input.height ?? card.cardHeight, "height"));
  return input.display === "sheet" && width < SHEET_MIN_WIDTH ? { width: SHEET_MIN_WIDTH, height: height * (SHEET_MIN_WIDTH / width) } : { width, height };
}
/** obstacles() without the layers inside a frame: a layer is clipped to its frame, so what hangs outside it is not seen. */
export function canvasObstacles(doc: Y.Doc, exclude: string[] = []): (Box & { id: string })[] {
  const all = values<Json>(doc, "artboards"), frames = new Set(all.filter((n) => n.type === "frame").map((n) => n.id as string));
  const local = new Set(all.filter((n) => frames.has(n.parentId) && isNativeNodeType(n.type)).map((n) => n.id as string));
  return obstacles(doc, exclude).filter((b) => !local.has(b.id));
}
/** The clear space needed between an obstacle and the box above it (`over`), and between it and the box below (`under`). */
export function labelRoom(doc: Y.Doc, gap: number, labels?: "card" | "frame"): { over: (id: string) => number; under: (id: string) => number } {
  const frames = labels ? values<Json>(doc, "artboards").filter((n) => n.type === "frame") : [], title = Math.max(gap, FRAME_LABEL_CLEARANCE);
  const titled = new Set(frames.map((n) => n.id as string));
  // a storyboard shot has its caption drawn under it
  const captioned = new Set(frames.filter((n) => n.makeType === "storyboard").map((n) => n.id as string));
  return { over: (id) => (titled.has(id) ? title : gap), under: (id) => (labels === "frame" ? title : gap) + (captioned.has(id) ? SHOT_CAPTION_BAND : 0) };
}
// `labels` keeps frame titles readable: "card" leaves the title of every frame on the canvas clear, and "frame" leaves
// room above the placed box for its own title too. Without it only `gap` separates boxes.
export function findFreeCentre(doc: Y.Doc, o: { near: { x: number; y: number }; width: number; height: number; gap?: number; exclude?: string[]; labels?: "card" | "frame" }): { x: number; y: number } {
  const gap = o.gap ?? PLACEMENT_GAP, w = finite(o.width, "width"), h = finite(o.height, "height");
  const near = { x: finite(o.near.x, "x"), y: finite(o.near.y, "y") }, obs = o.labels ? canvasObstacles(doc, o.exclude) : obstacles(doc, o.exclude);
  const { over, under } = labelRoom(doc, gap, o.labels);
  const free = (cx: number, cy: number) => !obs.some((b) =>
    b.left < cx + w / 2 + gap && b.left + b.width > cx - w / 2 - gap && b.top - over(b.id) < cy + h / 2 && b.top + b.height + under(b.id) > cy - h / 2);
  if (free(near.x, near.y)) return near;
  const nearest = (v: number[], at: number) => [...new Set(v)].sort((a, b) => Math.abs(a - at) - Math.abs(b - at)).slice(0, PLACEMENT_LINES);
  const xs = nearest([near.x, ...obs.flatMap((b) => [b.left + b.width + gap + w / 2, b.left - gap - w / 2])], near.x);
  const ys = nearest([near.y, ...obs.flatMap((b) => [b.top + b.height + under(b.id) + h / 2, b.top - over(b.id) - h / 2])], near.y);
  const cands = xs.flatMap((x) => ys.map((y) => ({ x, y, d: (x - near.x) ** 2 + (y - near.y) ** 2 }))).sort((a, b) => a.d - b.d);
  for (const c of cands) if (free(c.x, c.y)) return { x: c.x, y: c.y };
  return { x: Math.max(...obs.map((b) => b.left + b.width)) + gap + w / 2, y: near.y };
}
const freeInput = (doc: Y.Doc, input: PlaceItemInput, gap: number) => ({ ...input, ...findFreeCentre(doc, { near: { x: input.x, y: input.y }, ...placedSize(input), gap }) });
export const placeItemFree = (doc: Y.Doc, input: PlaceItemInput, origin: OpOrigin, gap = PLACEMENT_GAP): string => placeItem(doc, freeInput(doc, input, gap), origin);
export const PLACE_ONCE_ID = /^[A-Za-z0-9_:-]{1,100}$/;
export function placeItemOnce(doc: Y.Doc, id: string, input: PlaceItemInput, origin: OpOrigin, gap = PLACEMENT_GAP): { id: string; written: boolean } {
  if (!PLACE_ONCE_ID.test(id)) throw new Error(`placeItemOnce: bad node id ${JSON.stringify(id)}`);
  return tx(doc, origin, () => (hasNode(doc, id) ? { id, written: false } : (placeItemAs(doc, id, freeInput(doc, input, gap), origin), { id, written: true })));
}
export const hasNode = (doc: Y.Doc, id: string): boolean => arts(doc).has(id) || secs(doc).has(id);

export function createUndoManager(doc: Y.Doc, origin: OpOrigin = LOCAL): Y.UndoManager {
  assertOrigin(origin);
  const um = new Y.UndoManager([arts(doc), secs(doc)], { trackedOrigins: new Set([origin]), captureTimeout: 500 });
  type Meta = { meta: Map<unknown, unknown> };
  const add = (item: Meta | undefined, recs: unknown) => {
    if (item && Array.isArray(recs) && recs.length) item.meta.set(DETACH_META, [...((item.meta.get(DETACH_META) as DetachRecord[] | undefined) ?? []), ...recs]);
  };
  const onTx = (t: Y.Transaction) => { if (t.origin === origin && t.meta.has(DETACH_META)) add(um.undoStack.at(-1) as unknown as Meta | undefined, t.meta.get(DETACH_META)); };
  const onAdded = (e: { stackItem: Meta }) => { const from = (um as unknown as { currStackItem: Meta | null }).currStackItem; if (from && from !== e.stackItem) add(e.stackItem, from.meta.get(DETACH_META)); };
  doc.on("afterTransaction", onTx); um.on("stack-item-added", onAdded as never);
  const destroy = um.destroy.bind(um);
  um.destroy = () => { doc.off("afterTransaction", onTx); um.off("stack-item-added", onAdded as never); destroy(); };
  // A Yjs Undo or Redo writes no canvas meta, so nothing it writes points at what this peer received since its own last
  // write. Each step first names the state it is taken on (RESTORE_BASIS_KEY), so the sync server counts what the person
  // saw, such as a size another person set, as seen. Its own transaction, outside the manager's scope: the server reads a
  // named state as held for every later message of the connection, and the step itself runs in a transaction of Yjs's.
  const nameState = () => doc.transact(() => root(doc, "meta").set(RESTORE_BASIS_KEY, restoreBasis(doc)), origin);
  // Review of e44987f: a step that moves a member refits its group (refitAfterStep), so the size an Undo or Redo leaves is
  // the one a move leaves. The refit goes in the step's own transaction, so it is part of the one update the step sends
  // and of the step Redo or Undo takes back. Yjs's step joins this transaction; Yjs reads which stack the step goes on
  // (undoing, redoing) and the step it came from (currStackItem, read by the stack-item-added handlers that carry a
  // step's records) when the transaction ends, so both are set again for that; "stack-item-popped" is sent after it, as
  // Yjs sends it, with every type the step and its refit changed.
  type Step = ReturnType<Y.UndoManager["undo"]>;
  type Internals = { currStackItem: Step; undoing: boolean; redoing: boolean; emit: (name: string, args: unknown[]) => void };
  const internals = um as unknown as Internals;
  const step = (run: () => Step, flag: "undoing" | "redoing"): Step => {
    const emit = internals.emit, held: { popped: unknown[] | null; res: Step } = { popped: null, res: null };
    internals.emit = (name, args) => { if (name === "stack-item-popped") held.popped = args; else emit.call(um, name, args); };
    try {
      doc.transact((tr) => {
        held.res = run();
        if (!held.res) return;
        internals.currStackItem = held.res;
        internals[flag] = true;
        refitAfterStep(doc, tr);
      }, um);
    } finally { internals.emit = emit; internals[flag] = false; internals.currStackItem = null; }
    if (held.popped) emit.call(um, "stack-item-popped", held.popped);
    return held.res;
  };
  const undo = um.undo.bind(um), redo = um.redo.bind(um);
  um.undo = () => { if (um.canUndo()) nameState(); return step(undo, "undoing"); };
  um.redo = () => { if (um.canRedo()) nameState(); return step(redo, "redoing"); };
  return um;
}
function cloneJsonRecord(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${what} must be a plain object`);
  const check = (v: unknown): void => {
    if (v === null || typeof v === "string" || typeof v === "boolean") return;
    if (typeof v === "number") { if (!Number.isFinite(v)) throw new Error(`${what} must contain finite numbers`); return; }
    if (Array.isArray(v)) { for (const x of v) if (x !== undefined) check(x); return; }
    if (typeof v === "object") {
      if (Object.hasOwn(v, "__proto__")) throw new Error(`${what} cannot contain __proto__`);
      for (const x of Object.values(v as Record<string, unknown>)) if (x !== undefined) check(x);
      return;
    }
    throw new Error(`${what} must be JSON-serializable`);
  };
  check(value);
  try { return JSON.parse(JSON.stringify(value)) as Record<string, unknown>; }
  catch { throw new Error(`${what} must be JSON-serializable`); }
}
export const LIVE_PANEL_SIZE = { width: 360, height: 300 } as const;
export interface PinLivePanelInput {
  libraryId: string; version: number; source: string; targetIds: string[];
  x: number; y: number; width?: number; height?: number; name?: string; parentId?: string | null; state?: GenPanelState;
  artifactId?: string; props?: Record<string, unknown>; title?: string;
}
export function pinLivePanel(doc: Y.Doc, input: PinLivePanelInput, origin: OpOrigin): string {
  finite(input.x, "x"); finite(input.y, "y");
  const parentId = input.parentId ?? null;
  if (parentId !== null && !secs(doc).has(parentId)) throw new Error(`pinLivePanel: parent ${parentId} is not a section`);
  const node: LivePanelNode = LivePanelNodeSchema.parse({
    ...basePlaced(doc, { name: (input.name ?? input.title ?? "Generated panel").slice(0, 200), parentId, left: input.x, top: input.y, width: input.width ?? LIVE_PANEL_SIZE.width, height: input.height ?? LIVE_PANEL_SIZE.height }),
    type: LIVE_PANEL_NODE_TYPE, libraryId: input.libraryId, version: input.version, source: input.source, targetIds: [...new Set(input.targetIds)], state: input.state ?? {},
    ...(input.artifactId !== undefined ? { artifactId: input.artifactId } : {}),
    ...(input.props !== undefined ? { props: cloneJsonRecord(input.props, "pinLivePanel: props") } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...stamp(origin),
  });
  return tx(doc, origin, () => { put(doc, "artboards", node as unknown as Entity); touch(doc); return node.id; });
}
export interface PinWidgetPanelInput {
  title: string; artifactId: string; props?: Record<string, unknown>;
  x: number; y: number; width?: number; height?: number; targetIds?: string[];
  parentId?: string | null; state?: GenPanelState; name?: string;
}
export function pinWidgetPanel(doc: Y.Doc, input: PinWidgetPanelInput, origin: OpOrigin): string {
  finite(input.x, "x"); finite(input.y, "y");
  const width = input.width !== undefined ? finite(input.width, "width") : LIVE_PANEL_SIZE.width;
  const height = input.height !== undefined ? finite(input.height, "height") : LIVE_PANEL_SIZE.height;
  if (width <= 0 || height <= 0) throw new Error("pinWidgetPanel: width and height must be positive");
  const parentId = input.parentId ?? null;
  if (parentId !== null && !secs(doc).has(parentId)) throw new Error(`pinWidgetPanel: parent ${parentId} is not a section`);
  const props = input.props !== undefined ? cloneJsonRecord(input.props, "pinWidgetPanel: props") : {};
  const node: LivePanelNode = LivePanelNodeSchema.parse({
    ...basePlaced(doc, {
      name: (input.name ?? input.title).slice(0, 200), parentId, left: input.x, top: input.y,
      width: Math.min(WORLD_LIMIT, Math.max(BEHAVIOUR.minNodeEdge, width)),
      height: Math.min(WORLD_LIMIT, Math.max(BEHAVIOUR.minNodeEdge, height)),
    }),
    type: LIVE_PANEL_NODE_TYPE, libraryId: "widget", version: 1, source: `widget:${input.artifactId}`,
    targetIds: [...new Set(input.targetIds ?? [])], state: input.state ?? {},
    title: input.title, artifactId: input.artifactId, props, ...stamp(origin),
  });
  return tx(doc, origin, () => { put(doc, "artboards", node as unknown as Entity); touch(doc); return node.id; });
}
export interface UpdateLivePanelPatch {
  title?: string; artifactId?: string; props?: Record<string, unknown>;
  state?: Record<string, unknown>; width?: number; height?: number;
}
export function updateLivePanel(doc: Y.Doc, id: string, fields: UpdateLivePanelPatch, origin: OpOrigin): boolean {
  assertOrigin(origin);
  const n = getLivePanel(doc, id);
  if (!n) throw new Error(`live panel ${id} not found`);
  if (n.locked) return false;
  const next: Record<string, unknown> = {};
  if (fields.title !== undefined) {
    next.title = fields.title;
    if (n.title !== undefined && n.name === n.title) next.name = fields.title.slice(0, 200);
  }
  if (fields.artifactId !== undefined) next.artifactId = fields.artifactId;
  if (fields.props !== undefined) next.props = cloneJsonRecord(fields.props, "updateLivePanel: props");
  if (fields.state !== undefined) {
    const cleanState = Object.fromEntries(Object.entries(fields.state).filter(([, v]) => v !== undefined));
    next.state = GenPanelStateSchema.parse(cleanState);
  }
  if (fields.width !== undefined) {
    finite(fields.width, "width");
    if (fields.width <= 0) throw new Error("updateLivePanel: width must be positive");
    next.width = Math.min(WORLD_LIMIT, Math.max(BEHAVIOUR.minNodeEdge, fields.width));
  }
  if (fields.height !== undefined) {
    finite(fields.height, "height");
    if (fields.height <= 0) throw new Error("updateLivePanel: height must be positive");
    next.height = Math.min(WORLD_LIMIT, Math.max(BEHAVIOUR.minNodeEdge, fields.height));
  }
  if (!Object.keys(next).length) return false;
  LivePanelNodeSchema.parse({ ...n, ...next });
  const changed = Object.entries(next).some(([k, v]) => JSON.stringify((n as Record<string, unknown>)[k]) !== JSON.stringify(v));
  if (!changed) return false;
  tx(doc, origin, () => {
    patch(doc, "artboards", id, next);
    if (next.width !== undefined || next.height !== undefined) refitGroupsOf(doc, [id]);
    touch(doc);
  });
  return true;
}
export const listLivePanels = (doc: Y.Doc): LivePanelNode[] => listByType<LivePanelNode & Entity>(doc, LIVE_PANEL_NODE_TYPE) as LivePanelNode[];
export const getLivePanel = (doc: Y.Doc, id: string): LivePanelNode | null => { const n = get<Json>(doc, "artboards", id); return n?.type === LIVE_PANEL_NODE_TYPE ? (n as LivePanelNode) : null; };
export function setLivePanelState(doc: Y.Doc, id: string, patchState: Record<string, GenPanelState[string] | undefined>, origin: OpOrigin): boolean {
  const n = getLivePanel(doc, id);
  if (!n) throw new Error(`live panel ${id} not found`);
  if (n.locked) return false;
  const next: Record<string, unknown> = { ...n.state };
  for (const [k, v] of Object.entries(patchState)) if (v === undefined) delete next[k]; else next[k] = v;
  const state = GenPanelStateSchema.parse(next);
  if (JSON.stringify(state) === JSON.stringify(n.state)) return false;
  patchTouch(doc, "artboards", id, { state }, origin);
  return true;
}
