// The single mutation path for a Stash canvas doc. The web UI, the sync server and agents all call these functions.
// Mechanics ported from morphic-studio-clone/packages/doc/src/ops.ts (tx, put, patch, get, values, touch,
// nextOrderIndex, moveBy, setBounds, setVisible, setLocked, remove, setParent, duplicate, reorder, placement search,
// undo, clipboard). Dropped: generation lifecycle, layers/objects/tracks/clips, screenplay, f32 rounding.
// Added: the `item` node (CANVAS-MODEL.md 4.1) and its ops: placeItem, setView, setDisplay, explode, detach.
import * as Y from "yjs";
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import {
  CANVAS_SPEC,
  CanvasItemNodeSchema,
  FRAME_EDGE_MAX,
  VIEW_KEY_PATTERN,
  FRAME_CHILDREN_MAX,
  GROUP_NAME_MAX,
  GenPanelStateSchema,
  CANVAS_CARD_NODE_TYPE,
  LIVE_PANEL_NODE_TYPE,
  LivePanelNodeSchema,
  PartSnapshotSchema,
  WORLD_LIMIT,
  cardSize,
  isCardRowKey,
  type CanvasItemNode,
  type GenPanelState,
  type ItemKind,
  type LivePanelNode,
} from "@stash/schema";
import { slotNodeId, uuidv7 } from "./ids.ts";
import { BEHAVIOUR, type ItemNode, type Section } from "./schema.ts";
import { containerLockProblem, groupAbove, parentIndex, refitAutoInPlace, refitGroupsOf } from "./group-bounds.ts";

/** Loose origin type kept for the ported document/scene helpers. Canvas ops take OpOrigin. */
export type Origin = string | object | null;

/** Transaction origins. Humans: `local-user`. Server peer: `server`. Agents: `agent:<name>`. */
export type OpOrigin = "local-user" | "server" | `agent:${string}`;
/** Origin for edits made by this client's own user; undo tracks only this. */
export const LOCAL = "local-user" as const;
export const SERVER = "server" as const;
export const agentOrigin = (name: string): OpOrigin => {
  const o = `agent:${name}` as OpOrigin;
  assertOrigin(o);
  return o;
};

const AGENT_RE = /^agent:[A-Za-z0-9._-]{1,64}$/;
export function isOpOrigin(o: unknown): o is OpOrigin {
  return o === LOCAL || o === SERVER || (typeof o === "string" && AGENT_RE.test(o));
}
export function assertOrigin(o: unknown): asserts o is OpOrigin {
  if (!isOpOrigin(o)) throw new Error(`invalid origin ${JSON.stringify(o)}: use "local-user", "server" or "agent:<name>"`);
}

type Entity = Record<string, unknown> & { id: string };
type Json = Record<string, any>;
type MapName = "artboards" | "sections";

export const root = (doc: Y.Doc, name: MapName | "meta") => doc.getMap<any>(name);

function put(doc: Y.Doc, name: MapName, e: Entity): void {
  const m = new Y.Map<unknown>();
  const card = e.type === CANVAS_CARD_NODE_TYPE;
  for (const [k, v] of Object.entries(e)) {
    if (v === undefined) continue;
    // A card's checklist row is its own shared map (text, done, order on separate keys), also when a duplicate or a
    // paste brings it in as JSON: the sync gate refuses a plain row.
    m.set(k, card && isCardRowKey(k) && v !== null && typeof v === "object" && !(v instanceof Y.AbstractType) ? cardRowMap(v as Record<string, unknown>) : v);
  }
  root(doc, name).set(e.id, m);
}
/** A checklist row as a new shared map. @internal */
export function cardRowMap(row: Record<string, unknown>): Y.Map<unknown> {
  const m = new Y.Map<unknown>();
  for (const k of ["text", "done", "order"] as const) if (row[k] !== undefined) m.set(k, row[k]);
  return m;
}
export function get<T = Entity>(doc: Y.Doc, name: MapName, id: string): T | undefined {
  const m = root(doc, name).get(id) as Y.Map<unknown> | undefined;
  return m ? (m.toJSON() as T) : undefined;
}
function patch(doc: Y.Doc, name: MapName, id: string, fields: Record<string, unknown>): void {
  const m = root(doc, name).get(id) as Y.Map<unknown> | undefined;
  if (!m) throw new Error(`${name}/${id} not found`);
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) {
      if (m.has(k)) m.delete(k);
    } else if (m.get(k) !== v) m.set(k, v);
  }
}
/** Every write goes through here: one doc.transact per op, with a checked origin. */
const tx = <T>(doc: Y.Doc, origin: OpOrigin, fn: () => T): T => {
  assertOrigin(origin);
  let out!: T;
  doc.transact(() => {
    out = fn();
  }, origin);
  return out;
};
/**
 * Low-level helpers for agent-ops.ts in this package (phase 3). Not part of the CanvasOps API: callers outside
 * packages/doc must use the named ops. `patch` sets flat keys on one entity (undefined deletes the key).
 * @internal
 */
export const docInternals = {
  tx: <T>(doc: Y.Doc, origin: OpOrigin, fn: () => T): T => tx(doc, origin, fn),
  patch: (doc: Y.Doc, name: MapName, id: string, fields: Record<string, unknown>) => patch(doc, name, id, fields),
  get: <T = Entity>(doc: Y.Doc, name: MapName, id: string) => get<T>(doc, name, id),
  /** Maker layer (maker-ops.ts): insert a whole entity, list a map, stamp lastModified. */
  put: (doc: Y.Doc, name: MapName, e: Entity) => put(doc, name, e),
  values: <T = Entity>(doc: Y.Doc, name: MapName) => values<T>(doc, name),
  touch: (doc: Y.Doc) => touch(doc),
};

function values<T = Entity>(doc: Y.Doc, name: MapName): T[] {
  return [...root(doc, name).values()].map((m: Y.Map<unknown>) => m.toJSON() as T);
}
const touch = (doc: Y.Doc) => {
  const now = Date.now();
  root(doc, "meta").set("lastModifiedAt", now);
  root(doc, "meta").set("lastModified", new Date(now).toISOString());
};
const byOrder = (x: { orderIndex: string; id: string }, y: { orderIndex: string; id: string }) =>
  x.orderIndex < y.orderIndex ? -1 : x.orderIndex > y.orderIndex ? 1 : x.id < y.id ? -1 : 1;

/** Next top-level orderIndex; artboards and sections share one sequence. */
export function nextOrderIndex(doc: Y.Doc): string {
  const keys = [...values<Entity>(doc, "artboards"), ...values<Entity>(doc, "sections")]
    .map((e) => e.orderIndex as string)
    .filter(Boolean)
    .sort();
  return generateKeyBetween(keys.at(-1) ?? null, null);
}

export const SCHEMA_VERSION = 1;
export function initDoc(doc: Y.Doc, origin: OpOrigin = SERVER): void {
  tx(doc, origin, () => {
    const meta = root(doc, "meta");
    if (meta.get("schemaVersion")) return;
    const now = Date.now();
    meta.set("schemaVersion", SCHEMA_VERSION);
    meta.set("createdAt", new Date(now).toISOString());
    meta.set("lastModified", new Date(now).toISOString());
    meta.set("lastModifiedAt", now);
  });
}

const nodeMap = (doc: Y.Doc, id: string): MapName => (root(doc, "sections").has(id) ? "sections" : "artboards");
const finite = (v: number, what: string) => {
  if (!Number.isFinite(v)) throw new Error(`${what} must be a finite number`);
  // Coordinates past WORLD_LIMIT break the canvas math and are refused by the sync server (audit 2026-12-08).
  if (Math.abs(v) > WORLD_LIMIT) throw new Error(`${what} must be within ±${WORLD_LIMIT}`);
  return v;
};
const clampWorld = (v: number) => Math.min(WORLD_LIMIT, Math.max(-WORLD_LIMIT, v));

/** Keys that tie a node to the agent that made it or to a running job; a copy is a new, user-owned node. */
const AGENT_KEYS = ["createdBy", "genJobId", "genStatus", "genError"] as const;
function withoutAgentKeys<T extends Record<string, unknown>>(n: T): T {
  for (const k of AGENT_KEYS) delete n[k];
  return n;
}

// ---------- item nodes ----------

export interface PlaceItemInput {
  itemId: string;
  itemKind: ItemKind;
  part?: string | null;
  /** Node centre in world units. */
  x: number;
  y: number;
  /** Node size in world units; defaults to the card size of cache.width x cache.height. */
  width?: number;
  height?: number;
  display?: "card" | "sheet";
  /** Parent frame/artboard id; null = canvas root. */
  parentId?: string | null;
  /** Optional additions (not in the first contract): node name, draw-before-load cache, part names for explode. */
  name?: string;
  cache?: Partial<CanvasItemNode["cache"]>;
  parts?: string[];
}

const PART_RE = /^[A-Za-z][A-Za-z0-9-]*(\[\d+\])?$/;
/** Part names a card keeps for explode: unique `name` or `name[n]` strings. */
export const cleanParts = (parts: unknown): string[] =>
  Array.isArray(parts) ? [...new Set(parts.filter((p): p is string => typeof p === "string" && PART_RE.test(p)))] : [];

/** Place a library item on the canvas as an `item` node. Returns the node id. */
export function placeItem(doc: Y.Doc, input: PlaceItemInput, origin: OpOrigin): string {
  return placeItemAs(doc, uuidv7(), input, origin);
}

function placeItemAs(doc: Y.Doc, id: string, input: PlaceItemInput, origin: OpOrigin): string {
  if (!input.itemId) throw new Error("placeItem: itemId is required");
  const spec = CANVAS_SPEC[input.itemKind];
  if (!spec) throw new Error(`placeItem: unknown item kind ${JSON.stringify(input.itemKind)}`);
  if (input.part != null && !PART_RE.test(input.part)) throw new Error(`placeItem: bad part ${JSON.stringify(input.part)}`);
  const { width, height } = placedSize(input);
  return tx(doc, origin, () => {
    if (input.parentId && !root(doc, "sections").has(input.parentId) && !root(doc, "artboards").has(input.parentId)) {
      throw new Error(`placeItem: parent ${input.parentId} not found`);
    }
    if (input.parentId && isMakerParent(doc, input.parentId)) throw new Error("placeItem: an item cannot go inside a frame; add a layer instead");
    // The sync gate's rule: a card, a live panel or a frame layer is no item's parent (audit 2026-12-15).
    const parentType = input.parentId ? (root(doc, "artboards").get(input.parentId) as Y.Map<unknown> | undefined)?.get("type") : undefined;
    if (parentType !== undefined && parentType !== "item") throw new Error("placeItem: an item's parent must be a section or an item");
    const title = input.cache?.title ?? input.name ?? input.itemId;
    const node: ItemNode = {
      id,
      type: "item",
      name: input.name ?? title,
      orderIndex: nextOrderIndex(doc),
      parentId: input.parentId ?? null,
      left: finite(input.x, "x"),
      top: finite(input.y, "y"),
      width,
      height,
      scaleX: 1,
      scaleY: 1,
      angle: 0,
      visible: true,
      locked: false,
      itemId: input.itemId,
      itemKind: input.itemKind,
      part: input.part ?? null,
      display: input.display ?? spec.defaultDisplay,
      cache: {
        title,
        cover: input.cache?.cover ?? null,
        width: input.cache?.width && input.cache.width > 0 ? input.cache.width : width,
        height: input.cache?.height && input.cache.height > 0 ? input.cache.height : height,
        ...(input.cache?.colors ? { colors: [...input.cache.colors] } : {}),
      },
      subdocGuid: null,
      embedded: null,
      detachedFrom: null,
      parts: cleanParts(input.parts),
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

/** Attached (not detached) part nodes of an item node. */
export function partsOf(doc: Y.Doc, id: string): ItemNode[] {
  return values<ItemNode>(doc, "artboards")
    .filter((n) => n.type === "item" && n.parentId === id && n.part != null && !n.detachedFrom)
    .sort(byOrder);
}

/** Space between a frame and its duplicate, world units. */
export const FRAME_DUPLICATE_GAP = 80;
/** Native maker nodes (text, layer, shape, swatch) belong to a frame and go wherever it goes. */
const NATIVE = new Set(["text", "layer", "shape", "swatch"]);
const isNative = (n: Record<string, unknown> | undefined) => !!n && NATIVE.has(n.type as string);
/** True when `id` is a frame (an `artboards` entry of type "frame"). */
/**
 * A page view (S3a-2a): a site frame with a `sitePage`. It shows one page of a site make another frame owns and is
 * presentation only. Fails closed: a copy that kept `sitePage` but lost its makeId is still a view (and shows
 * "Site owner unavailable"), never an owner or a build source.
 */
export function isSitePageView(frame: { readonly makeType?: unknown; readonly sitePage?: unknown; readonly [k: string]: unknown } | null | undefined): boolean {
  return !!frame && frame.makeType === "site" && typeof frame.sitePage === "string";
}

function isMakerParent(doc: Y.Doc, id: string): boolean {
  return (root(doc, "artboards").get(id) as Y.Map<unknown> | undefined)?.get("type") === "frame";
}
/** Native children of a frame, back to front. */
export function frameChildIds(doc: Y.Doc, frameId: string): string[] {
  return values<Entity>(doc, "artboards")
    .filter((n) => n.parentId === frameId && isNative(n))
    .sort(byOrder as (a: Entity, b: Entity) => number)
    .map((n) => n.id);
}

/**
 * Children that move with a node: every member of a section (a detached part in it too), an item's attached parts, a
 * frame's layers. A detached copy is never a child of an item node. `index` is parentIndex(doc), built once per op.
 */
function childrenOf(doc: Y.Doc, id: string, index: Map<string, string[]>): string[] {
  const kids = index.get(id) ?? [];
  if (root(doc, "sections").has(id)) return kids;
  return kids.filter((c) => {
    const m = root(doc, "artboards").get(c) as Y.Map<unknown> | undefined;
    return !(m?.get("type") === "item" && m.get("detachedFrom"));
  });
}

/** Validate a flat view patch against CANVAS_SPEC[kind].viewKeys. Throws on any unknown key or non-JSON value. */
export function validateView(kind: ItemKind, view: Record<string, unknown>): void {
  const allowed = CANVAS_SPEC[kind]?.viewKeys ?? [];
  const keys = Object.keys(view);
  if (!keys.length) throw new Error("setView: empty view patch");
  for (const k of keys) {
    if (!VIEW_KEY_PATTERN.test(k)) throw new Error(`setView: ${k} is not a view key (view<Name>)`);
    if (!allowed.includes(k)) throw new Error(`setView: ${k} is not allowed for ${kind} (allowed: ${allowed.join(", ") || "none"})`);
    const v = view[k];
    if (v === undefined) continue; // removes the key
    if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") throw new Error(`setView: ${k} is not JSON`);
    if (typeof v === "number" && !Number.isFinite(v)) throw new Error(`setView: ${k} must be finite`);
    if (v !== null && typeof v === "object") {
      try {
        JSON.stringify(v);
      } catch {
        throw new Error(`setView: ${k} is not JSON`);
      }
    }
  }
}

/** Patch flat view* keys of one item node. `undefined` removes a key. */
export function setView(doc: Y.Doc, id: string, view: Record<`view${string}`, unknown>, origin: OpOrigin): void {
  assertOrigin(origin);
  const n = itemNode(doc, id);
  validateView(n.itemKind, view);
  tx(doc, origin, () => {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(view)) clean[k] = v !== null && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v;
    patch(doc, "artboards", id, clean);
    touch(doc);
  });
}

/** Smallest sheet width in world units: a sheet shows the item's own layout. */
export const SHEET_MIN_WIDTH = 480;

/**
 * Card or sheet. A sheet grows the node (keeping aspect) to at least SHEET_MIN_WIDTH; a card returns to card size.
 * A locked node keeps its display and size (N2a: lock blocks resize).
 */
export function setDisplay(doc: Y.Doc, id: string, display: "card" | "sheet", origin: OpOrigin): void {
  if (display !== "card" && display !== "sheet") throw new Error(`setDisplay: bad display ${JSON.stringify(display)}`);
  assertOrigin(origin);
  const n = itemNode(doc, id);
  if (n.locked) throw new Error(`${id} is locked`);
  tx(doc, origin, () => {
    if (n.display === display) return;
    let { width, height } = n;
    if (display === "sheet" && width < SHEET_MIN_WIDTH) {
      const s = SHEET_MIN_WIDTH / width;
      width = SHEET_MIN_WIDTH;
      height = Math.round(height * s);
    } else if (display === "card") {
      const c = cardSize(n.cache.width, n.cache.height);
      width = c.cardWidth;
      height = c.cardHeight;
    }
    patch(doc, "artboards", id, { display, width, height });
    refitGroupsOf(doc, [id]);
    touch(doc);
  });
}

/** Replace the stored part names of an item node (the host refreshes them when it loads the item). */
export function setItemParts(doc: Y.Doc, id: string, parts: string[], origin: OpOrigin): void {
  assertOrigin(origin);
  itemNode(doc, id);
  const clean = cleanParts(parts);
  tx(doc, origin, () => {
    const m = root(doc, "artboards").get(id) as Y.Map<unknown>;
    const cur = m.get("parts");
    if (JSON.stringify(cur ?? []) === JSON.stringify(clean)) return;
    m.set("parts", clean);
    touch(doc);
  });
}

/** World size of one exploded part node. */
/** Width / height of each image part ("assets[2]": 1.5), known to the caller from the loaded item. */
export type PartRatios = Readonly<Record<string, number>>;

/** Long side of an image part sized to its own ratio (review WARN 11: no square letterboxing). */
const ASSET_SIDE = 240;

export function partSize(part: string, ratio?: number): { width: number; height: number } {
  const base = part.replace(/\[\d+\]$/, "");
  if (base === "assets" && ratio && Number.isFinite(ratio) && ratio > 0) {
    const r = Math.min(4, Math.max(0.25, ratio));
    return r >= 1 ? { width: ASSET_SIDE, height: Math.round(ASSET_SIDE / r) } : { width: Math.round(ASSET_SIDE * r), height: ASSET_SIDE };
  }
  switch (base) {
    case "palette":
    case "swatches":
      return { width: 320, height: 120 };
    case "prompt":
    case "text":
    case "body":
      return { width: 320, height: 200 };
    case "typefaces":
      return { width: 240, height: 160 };
    default:
      return { width: 200, height: 200 };
  }
}

const partLabel = (part: string) => part.replace(/\[(\d+)\]$/, (_, i: string) => ` ${Number(i) + 1}`);

/**
 * Explode a design kit, brand guideline or site template into one item node per part, laid out in a grid to the
 * right of the source. Parts keep the same itemId (references, never copies), get `part` set, `parentId` = source
 * node and `detachedFrom: null`. Exploding twice returns the existing part ids. With `ratios`, image parts take their
 * own aspect ratio instead of a 200px square.
 */
export function explode(doc: Y.Doc, id: string, origin: OpOrigin, ratios?: PartRatios): string[] {
  assertOrigin(origin);
  const n = itemNode(doc, id);
  if (n.part != null) throw new Error(`explode: ${id} is already a part (${n.part})`);
  if (!CANVAS_SPEC[n.itemKind].explodable) throw new Error(`explode: ${n.itemKind} is not explodable`);
  const parts = cleanParts(n.parts);
  if (!parts.length) throw new Error(`explode: item ${n.itemId} has no parts on this node (load the item first)`);
  return tx(doc, origin, () => {
    const existing = partsOf(doc, id);
    if (existing.length) return existing.map((p) => p.id);
    const gap = BEHAVIOUR.explodeGap;
    const cols = Math.ceil(Math.sqrt(parts.length));
    const sizes = parts.map((part) => partSize(part, ratios?.[part]));
    const cellW = Math.max(...sizes.map((s) => s.width));
    const cellH = Math.max(...sizes.map((s) => s.height));
    const x0 = n.left + (n.width * n.scaleX) / 2 + gap * 2;
    const y0 = n.top - (n.height * n.scaleY) / 2;
    const out: string[] = [];
    parts.forEach((part, i) => {
      const s = sizes[i]!;
      const col = i % cols;
      const row = Math.floor(i / cols);
      // A stable id from the source node and part (canvas audit B04): two tabs exploding at once write the same keys,
      // so each part appears once after the merge. Only an attached part lives under it: detach moves the copy to a
      // fresh id, so a peer's blind Explode can never replace a detached copy. A node already under the key (a copy
      // detached in place by an earlier build of this branch) is never overwritten: that part takes a fresh id.
      const slot = slotNodeId(id, `part:${part}`);
      const child: ItemNode = {
        id: root(doc, "artboards").has(slot) ? uuidv7() : slot,
        type: "item",
        name: `${n.name} · ${partLabel(part)}`,
        orderIndex: nextOrderIndex(doc),
        parentId: id,
        left: x0 + col * (cellW + gap) + s.width / 2,
        top: y0 + row * (cellH + gap) + s.height / 2,
        width: s.width,
        height: s.height,
        scaleX: 1,
        scaleY: 1,
        angle: 0,
        visible: true,
        locked: false,
        itemId: n.itemId,
        itemKind: n.itemKind,
        part,
        display: "card",
        cache: { title: `${n.cache.title} · ${partLabel(part)}`, cover: null, width: s.width, height: s.height, ...(n.cache.colors ? { colors: [...n.cache.colors] } : {}) },
        subdocGuid: null,
        embedded: null,
        detachedFrom: null,
        // Parts an agent makes are its own, so remove_nodes can tidy them (audit 2026-12-08).
        ...(origin.startsWith("agent:") ? { createdBy: origin } : {}),
      };
      CanvasItemNodeSchema.parse(child);
      put(doc, "artboards", child as unknown as Entity);
      out.push(child.id);
    });
    refitGroupsOf(doc, [id]);
    touch(doc);
    return out;
  });
}

/** Base name of a part ("typefaces[2]" -> "typefaces"). */
export const partBase = (part: string) => part.replace(/\[\d+\]$/, "");

/**
 * Detach an exploded part from its source node: sets `detachedFrom` to the source node id and clears `parentId`, so
 * the part moves and lives on its own. `embedded` optionally carries the canvas-owned copy (palette swatches, prompt
 * text). Only parts listed in CANVAS_SPEC[kind].detachable can be detached. The copy gets a new id, returned: the
 * part's own id is the stable one Explode writes, and a peer exploding the same card at the same time would replace
 * whatever lives under it (canvas audit B04). The new id comes from the attachment being removed, so two tabs
 * detaching the same attachment at once write one key and the merge keeps one copy; Explode never writes it.
 */
export function detach(doc: Y.Doc, id: string, origin: OpOrigin, embedded?: Record<string, unknown> | null): string {
  assertOrigin(origin);
  const n = itemNode(doc, id);
  if (n.part == null) throw new Error(`detach: ${id} is not a part node`);
  if (n.detachedFrom) throw new Error(`detach: ${id} is already detached from ${n.detachedFrom}`);
  const allowed = CANVAS_SPEC[n.itemKind].detachable;
  if (!allowed.includes(partBase(n.part))) {
    throw new Error(`detach: part ${n.part} of ${n.itemKind} is not detachable (allowed: ${allowed.join(", ") || "none"})`);
  }
  const parent = n.parentId ? get<ItemNode>(doc, "artboards", n.parentId) : undefined;
  if (!parent || parent.type !== "item") throw new Error(`detach: ${id} has no source item node`);
  // The copy is checked as the sync server checks it (C2 review WARN 5): bounded, a palette or a prompt, nothing else.
  const copy = embedded == null ? null : (PartSnapshotSchema.parse(JSON.parse(JSON.stringify(embedded))) as Record<string, unknown>);
  // The copy's id comes from this attachment's own shared map (its Yjs item id), not from the part id alone: every
  // replica sees the same attachment with the same item id, and each later Explode makes a new one. Two tabs detaching
  // it at once write one key; a slot another tab freed or still holds plays no part (C2 review WARN 3).
  const nodes = root(doc, "artboards");
  const src = (nodes.get(id) as unknown as { _item?: { id: { client: number; clock: number } } | null })._item?.id;
  const slot = src ? `detached:${src.client}:${src.clock}` : "detached";
  let k = 0;
  while (nodes.has(slotNodeId(id, slot, k))) k++;
  return tx(doc, origin, () => {
    const out = { ...(get<Entity>(doc, "artboards", id) as Entity), id: slotNodeId(id, slot, k), detachedFrom: parent.id, parentId: null, embedded: copy } as Entity;
    root(doc, "artboards").delete(id);
    put(doc, "artboards", out);
    touch(doc);
    // The undo step of this transaction records which attachment became which copy (createUndoManager), so an undo or
    // redo that would lose the part can be refused (C2 review BLOCK 1).
    const t = (doc as unknown as { _transaction: Y.Transaction | null })._transaction;
    const rec: DetachRecord = { partId: id, copyId: out.id, sourceId: parent.id, part: n.part! };
    t?.meta.set(DETACH_META, [...((t.meta.get(DETACH_META) as DetachRecord[] | undefined) ?? []), rec]);
    return out.id;
  });
}

/** Undo-step meta key: the detaches a step made (`DetachRecord[]`). */
export const DETACH_META = "stash:detach";
/** One detach: the attached part `partId` of `sourceId` became the loose copy `copyId`. */
export interface DetachRecord {
  partId: string;
  copyId: string;
  sourceId: string;
  part: string;
}

/** Every item node, back to front. Each parses with CanvasItemNodeSchema. */
export function listItemNodes(doc: Y.Doc): CanvasItemNode[] {
  return values<ItemNode>(doc, "artboards")
    .filter((n) => n.type === "item")
    .sort(byOrder);
}

// ---------- create ----------

/** A section (group) name: trimmed, 1..GROUP_NAME_MAX characters. Throws otherwise. */
export function groupName(name: unknown): string {
  const n = typeof name === "string" ? name.trim() : "";
  if (!n) throw new Error("a group name cannot be empty");
  if (n.length > GROUP_NAME_MAX) throw new Error(`a group name is at most ${GROUP_NAME_MAX} characters`);
  return n;
}

export function createSection(
  doc: Y.Doc,
  o: { left: number; top: number; width?: number; height?: number; name?: string },
  origin: OpOrigin,
): string {
  return tx(doc, origin, () => {
    const s: Section = {
      id: uuidv7(),
      type: "section",
      sectionType: "default",
      name: groupName(o.name ?? "Section"),
      orderIndex: nextOrderIndex(doc),
      parentId: null,
      left: o.left,
      top: o.top,
      width: o.width ?? BEHAVIOUR.sectionSize.width,
      height: o.height ?? BEHAVIOUR.sectionSize.height,
      scaleX: 1,
      scaleY: 1,
      angle: 0,
      visible: true,
      locked: false,
      autoFitEnabled: false,
    };
    put(doc, "sections", s as unknown as Entity);
    touch(doc);
    return s.id;
  });
}

// ---------- edit ----------

/**
 * Move nodes by (dx, dy). Children (section members, attached parts) move with their parent. Locked nodes stay,
 * except a frame's layers: they are stored in world space, so a locked layer moves with its frame to keep its place
 * in it (audit 2026-12-09).
 */
export function moveBy(doc: Y.Doc, ids: string[], dx: number, dy: number, origin: OpOrigin): void {
  finite(dx, "dx");
  finite(dy, "dy");
  tx(doc, origin, () => {
    const seen = new Set<string>();
    const index = parentIndex(doc);
    const visit = (id: string, inFrame = false) => {
      if (seen.has(id)) return;
      const name = nodeMap(doc, id);
      const e = get<Entity>(doc, name, id);
      if (!e || (e.locked && !(inFrame && isNative(e)))) return;
      // A locked native layer skipped as a selected node can still move with its frame.
      seen.add(id);
      patch(doc, name, id, { left: clampWorld((e.left as number) + dx), top: clampWorld((e.top as number) + dy) });
      for (const c of childrenOf(doc, id, index)) visit(c, e.type === "frame");
    };
    for (const id of ids) visit(id);
    refitGroupsOf(doc, [...seen].filter((id) => !root(doc, "sections").has(id)));
    touch(doc);
  });
}

export function setBounds(
  doc: Y.Doc,
  id: string,
  b: Partial<{ left: number; top: number; width: number; height: number }>,
  origin: OpOrigin,
): void {
  const name = nodeMap(doc, id);
  const e = get<Entity>(doc, name, id);
  if (e?.locked) return;
  tx(doc, origin, () => {
    const fields: Record<string, unknown> = Object.fromEntries(Object.entries(b).filter(([, v]) => Number.isFinite(v)));
    if (fields.width !== undefined) fields.width = Math.min(WORLD_LIMIT, Math.max(BEHAVIOUR.minNodeEdge, fields.width as number));
    if (fields.height !== undefined) fields.height = Math.min(WORLD_LIMIT, Math.max(BEHAVIOUR.minNodeEdge, fields.height as number));
    if (fields.left !== undefined) fields.left = clampWorld(fields.left as number);
    if (fields.top !== undefined) fields.top = clampWorld(fields.top as number);
    // Maker layer: a frame edge stays within FRAME_EDGE_MAX (the sync gate refuses more), and a size set by hand
    // is no longer its preset.
    if (e?.type === "frame") {
      if (fields.width !== undefined) fields.width = Math.min(FRAME_EDGE_MAX, fields.width as number);
      if (fields.height !== undefined) fields.height = Math.min(FRAME_EDGE_MAX, fields.height as number);
      if ((fields.width !== undefined && fields.width !== e.width) || (fields.height !== undefined && fields.height !== e.height)) fields.presetId = "custom";
    }
    patch(doc, name, id, fields);
    if (name === "artboards") refitGroupsOf(doc, [id]);
    touch(doc);
  });
}

/** Resize keeping the node centre. Locked nodes are not resized. */
export function resizeNode(doc: Y.Doc, id: string, width: number, height: number, origin: OpOrigin): void {
  finite(width, "width");
  finite(height, "height");
  if (width <= 0 || height <= 0) throw new Error("resizeNode: width and height must be positive");
  assertOrigin(origin);
  const name = nodeMap(doc, id);
  const e = get<Entity>(doc, name, id);
  if (!e) throw new Error(`node ${id} not found`);
  if (e.locked) return;
  setBounds(doc, id, { width, height }, origin);
}

export function rename(doc: Y.Doc, id: string, name: string, origin: OpOrigin): void {
  // Every node name is at most 200 characters (the sync gate refuses a longer section name; node schemas cap theirs).
  if (typeof name !== "string" || name.length > GROUP_NAME_MAX) throw new Error(`rename: a name is at most ${GROUP_NAME_MAX} characters`);
  tx(doc, origin, () => {
    patch(doc, nodeMap(doc, id), id, { name });
    touch(doc);
  });
}

export function setVisible(doc: Y.Doc, ids: string[], visible: boolean, origin: OpOrigin): void {
  tx(doc, origin, () => {
    for (const id of ids) patch(doc, nodeMap(doc, id), id, { visible });
    touch(doc);
  });
}

export function setLocked(doc: Y.Doc, ids: string[], locked: boolean, origin: OpOrigin): void {
  tx(doc, origin, () => {
    for (const id of ids) patch(doc, nodeMap(doc, id), id, { locked });
    touch(doc);
  });
}

/**
 * The first locked attached part of item node `id` (it would go with the node on delete), or null. Only an item node
 * takes its parts with it: a section that holds a part just dissolves, so it never counts.
 */
export function lockedPartOf(doc: Y.Doc, id: string): ItemNode | null {
  if (get<ItemNode>(doc, "artboards", id)?.type !== "item") return null;
  return partsOf(doc, id).find((p) => p.locked) ?? null;
}

/**
 * Set a node's parentId with its type and orderIndex (unchanged values written too), so a peer's concurrent membership
 * change (applyMembership) and this one resolve to one peer's whole membership, never a mix (audit 2026-12-15).
 */
function writeParent(doc: Y.Doc, id: string, parentId: string | null): void {
  const m = root(doc, "artboards").get(id) as Y.Map<unknown>;
  m.set("type", m.get("type"));
  m.set("parentId", parentId);
  if (m.get("orderIndex") !== undefined) m.set("orderIndex", m.get("orderIndex"));
}

/**
 * Delete nodes. An item node takes its attached parts with it (detached parts stay). Deleting a section only clears
 * its members' parentId, as in Morphic.
 */
export function remove(doc: Y.Doc, ids: string[], origin: OpOrigin): void {
  tx(doc, origin, () => {
    const left = new Set(ids.map((id) => groupAbove(doc, id)).filter((g): g is string => g !== null));
    for (const id of ids) {
      // A locked node stays (the inspector greys out Delete for it; the keyboard and the agent must agree).
      if (get<Json>(doc, "artboards", id)?.locked === true || get<Json>(doc, "sections", id)?.locked === true) continue;
      // So does a node with a locked attached part: it would take the part with it, and a part needs its parent (N2a).
      if (lockedPartOf(doc, id)) continue;
      if (root(doc, "sections").has(id)) {
        root(doc, "sections").delete(id);
        for (const a of values<Entity>(doc, "artboards").filter((a) => a.parentId === id)) writeParent(doc, a.id, null);
        continue;
      }
      if (!root(doc, "artboards").has(id)) continue;
      for (const p of partsOf(doc, id)) root(doc, "artboards").delete(p.id);
      // A frame takes its native nodes with it (they are invalid without a frame parent).
      if (isMakerParent(doc, id)) for (const c of frameChildIds(doc, id)) root(doc, "artboards").delete(c);
      // A detached part keeps its provenance id even when the source node is gone.
      root(doc, "artboards").delete(id);
    }
    refitAutoInPlace(doc, [...left].filter((g) => root(doc, "sections").has(g)));
    touch(doc);
  });
}

/** Put nodes into a section (parentId = section id) or take them out (null). Sections do not nest. */
export function setParent(doc: Y.Doc, ids: string[], parentId: string | null, origin: OpOrigin): string[] {
  // Maker layer: native nodes move only between frames; frames and items go into sections (or the root).
  const toFrame = parentId !== null && isMakerParent(doc, parentId);
  if (parentId !== null && !toFrame && !root(doc, "sections").has(parentId)) throw new Error(`parent ${parentId} is not a section or a frame`);
  for (const id of ids) {
    if (root(doc, "sections").has(id)) throw new Error(`${id} is a section; sections cannot have a parent`);
    if (!root(doc, "artboards").has(id)) throw new Error(`node ${id} not found`);
    const native = isNative(get<Entity>(doc, "artboards", id));
    if (native !== toFrame) throw new Error(native ? `${id} is a frame layer; its parent must be a frame` : `${id} cannot go inside a frame`);
  }
  if (toFrame && isSitePageView(get<Json>(doc, "artboards", parentId!))) throw new Error(`frame ${parentId} is a page view; it takes no layers`);
  return tx(doc, origin, () => {
    const changed: string[] = [];
    for (const id of ids) {
      const a = get<Entity>(doc, "artboards", id)!;
      if ((a.parentId ?? null) === parentId) continue;
      writeParent(doc, id, parentId);
      changed.push(id);
    }
    if (changed.length) touch(doc);
    return changed;
  });
}

// ---------- copies of canvas-owned subdocs ----------

/** A node that owns a text subdoc (`project:<id>:doc:<subdocGuid>`) gets a fresh guid on copy; listeners copy content. */
export interface SubdocCopy {
  kind: "doc";
  from: string;
  to: string;
  artboardId: string;
}
const copyListeners = new WeakMap<Y.Doc, Set<(copies: SubdocCopy[]) => void>>();
export function onSubdocCopy(doc: Y.Doc, fn: (copies: SubdocCopy[]) => void): () => void {
  const set = copyListeners.get(doc) ?? new Set();
  copyListeners.set(doc, set);
  set.add(fn);
  return () => set.delete(fn);
}
const notifyCopies = (doc: Y.Doc, copies: SubdocCopy[]) => {
  if (copies.length) for (const fn of copyListeners.get(doc) ?? []) fn(copies);
};
function renewSubdocs(n: Json, copies: SubdocCopy[]): void {
  if (typeof n.subdocGuid === "string" && n.subdocGuid) {
    const to = uuidv7();
    copies.push({ kind: "doc", from: n.subdocGuid, to, artboardId: n.id });
    n.subdocGuid = to;
  }
}

/**
 * Duplicate: +50,+50, " (copy)", new ids. Copies of an item node stay references to the same itemId. A duplicated
 * section (group) brings copies of its members, same offset, in the new group; a member duplicated alone stays in its
 * group. Groups that fit their members are refitted.
 */
export function duplicate(doc: Y.Doc, ids: string[], origin: OpOrigin): string[] {
  const wanted = new Set(ids);
  return tx(doc, origin, () => {
    const index = parentIndex(doc);
    const groups = new Set([...wanted].filter((id) => root(doc, "sections").has(id)));
    // What each duplicated group brings: its members, and a member frame's layers.
    const brought = [...groups].flatMap((sid) => (index.get(sid) ?? []).flatMap((m) => [m, ...(isMakerParent(doc, m) ? frameChildIds(doc, m) : [])]));
    // A new body must be registered before the parent update. Duplicate cannot do that synchronously,
    // and Yjs will not roll back earlier writes if a later node fails.
    for (const id of [...wanted, ...brought]) {
      if (root(doc, nodeMap(doc, id)).get(id)?.get("subdocGuid") != null) {
        throw new Error("Cannot duplicate a selection containing a legacy body");
      }
    }
    const out: string[] = [];
    const refit = new Set<string>();
    const off = BEHAVIOUR.duplicateOffset;
    // Copies that land beside their source (not inside a copied frame or group).
    const parentOf = (pid: unknown) => (typeof pid === "string" ? root(doc, "artboards").get(pid)?.get("parentId") : undefined);
    const comesAlong = (e: Json) =>
      typeof e.parentId === "string" &&
      ((isNative(e) && (wanted.has(e.parentId) || groups.has(parentOf(e.parentId) as string))) || groups.has(e.parentId));
    // One container-lock rule (review W6): a copy never joins a locked group or a locked frame.
    for (const id of ids) {
      const e = get<Json>(doc, nodeMap(doc, id), id);
      if (!e || comesAlong(e) || (e.type === "item" && e.part != null && !e.detachedFrom)) continue;
      const lock = containerLockProblem(doc, e.parentId);
      if (lock) throw new Error(`Cannot duplicate ${id}: ${lock}`);
    }
    for (const id of ids) {
      const mapName = nodeMap(doc, id);
      const e = get<Json>(doc, mapName, id);
      if (!e || generating(e)) continue;
      // A layer whose frame is copied too (alone or in a copied group) comes along with the frame, and so does a
      // member of a copied group; copying it again would double it or add a layer to the source frame.
      if (comesAlong(e)) continue;
      // A full frame takes no more layers (the sync server refuses a frame past FRAME_CHILDREN_MAX).
      if (isNative(e) && typeof e.parentId === "string" && frameChildIds(doc, e.parentId).length >= FRAME_CHILDREN_MAX) continue;
      const copy: Json = {
        ...e,
        id: uuidv7(),
        // Names stay inside the schema cap and positions inside the world, however many times a node is copied.
        name: `${String(e.name).slice(0, 200 - " (copy)".length)} (copy)`,
        orderIndex: nextOrderIndex(doc),
        left: clampWorld(e.left + off),
        top: clampWorld(e.top + off),
      };
      // A duplicated part is its own node; it is not a second attached part of the source.
      if (copy.type === "item" && copy.part != null && copy.parentId && !copy.detachedFrom) copy.parentId = null;
      // Maker layer: a frame copy is a new make (one make per frame) and goes beside its source, not on top of it.
      // One shift for the frame and its layers, kept inside the world: the sync server refuses a left past WORLD_LIMIT
      // (audit 2026-12-15), and a shift clamped layer by layer would pile its layers up at the edge (Astra review WARN 3).
      const frameShift = copy.type === "frame" ? frameCopyShift(doc, e, e.width + FRAME_DUPLICATE_GAP, 0) : null;
      if (frameShift) {
        copy.makeId = null;
        // A copy of a page view is a plain frame (S3a-2a decision 3).
        delete copy.sitePage;
        copy.left = e.left + frameShift.dx;
        copy.top = e.top;
      }
      withoutAgentKeys(copy);
      put(doc, mapName, copy as Entity);
      out.push(copy.id as string);
      if (typeof copy.parentId === "string" && root(doc, "sections").has(copy.parentId)) refit.add(copy.parentId);
      // A duplicated frame gets copies of its native nodes, same offset, in the same stacking order.
      if (frameShift) copyLayers(doc, id, copy.id, frameShift.dx, 0);
      // A duplicated group gets copies of its members (frames with their layers), same offset, in the same order.
      if (mapName === "sections") {
        const members = (index.get(id) ?? [])
          .map((m) => get<Json>(doc, "artboards", m)!)
          .filter((m) => !generating(m))
          .sort(byOrder as (a: Json, b: Json) => number);
        const renamed = new Map<string, string>();
        const copies: Json[] = [];
        /** A member frame and its layers move by one shift, kept inside the world (Astra review WARN 3). */
        const shifts = new Map<string, { dx: number; dy: number }>();
        // Copies are put after the loop, so each takes the key after the last one: their stacking order is the members'.
        let key: string | null = null;
        const nextKey = () => (key = key === null ? nextOrderIndex(doc) : generateKeyBetween(key, null));
        const shifted = (n: Json, parentId: string): Json => ({ ...n, id: uuidv7(), parentId, orderIndex: nextKey(), left: clampWorld(n.left + off), top: clampWorld(n.top + off) });
        for (const m of members) {
          const mc = shifted(m, copy.id as string);
          renamed.set(m.id, mc.id);
          if (mc.type === "frame") {
            mc.makeId = null;
            delete mc.sitePage;
            const sh = frameCopyShift(doc, m, off, off);
            shifts.set(m.id, sh);
            mc.left = m.left + sh.dx;
            mc.top = m.top + sh.dy;
          }
          copies.push(mc);
          // An exploded kit keeps its attached parts (review W3).
          if (mc.type === "item")
            for (const pid of index.get(m.id) ?? []) {
              const p = get<Json>(doc, "artboards", pid);
              if (p?.type === "item" && p.part != null && !p.detachedFrom) copies.push(shifted(p, mc.id));
            }
        }
        // A copied panel follows the copied frame, not the source (review W2).
        for (const mc of copies) {
          if (Array.isArray(mc.targetIds)) mc.targetIds = mc.targetIds.map((t: string) => renamed.get(t) ?? t);
          put(doc, "artboards", withoutAgentKeys(mc) as Entity);
        }
        for (const m of members) {
          const sh = shifts.get(m.id);
          if (sh) copyLayers(doc, m.id, renamed.get(m.id)!, sh.dx, sh.dy);
        }
        refit.add(copy.id as string);
      }
    }
    if (refit.size) refitAutoInPlace(doc, refit);
    touch(doc);
    return out;
  });
}

/**
 * A generation placeholder (pending or failed): its reserved item does not exist for anyone but the job, so the sync
 * server refuses a copy. Duplicate and paste skip it (audit 2026-12-15), as membership and replace refuse it.
 */
const generating = (n: Json) => n.genJobId != null;

/**
 * The shift, up to (dx, dy) and never negative, that keeps a copy of frame `f` and of every layer in it inside the world.
 * One shift for all of them keeps each layer's place in its frame (Astra review WARN 3).
 */
function frameCopyShift(doc: Y.Doc, f: Json, dx: number, dy: number): { dx: number; dy: number } {
  let left = f.left as number;
  let top = f.top as number;
  for (const cid of frameChildIds(doc, f.id)) {
    const c = get<Json>(doc, "artboards", cid);
    if (!c) continue;
    left = Math.max(left, c.left);
    top = Math.max(top, c.top);
  }
  return { dx: Math.max(0, Math.min(dx, WORLD_LIMIT - left)), dy: Math.max(0, Math.min(dy, WORLD_LIMIT - top)) };
}

/** Copies of frame `from`'s layers into frame `to`, shifted by (dx, dy), in the same stacking order. */
function copyLayers(doc: Y.Doc, from: string, to: string, dx: number, dy: number): void {
  for (const cid of frameChildIds(doc, from)) {
    const c = get<Json>(doc, "artboards", cid)!;
    const cc: Json = { ...c, id: uuidv7(), parentId: to, orderIndex: nextOrderIndex(doc), left: clampWorld(c.left + dx), top: clampWorld(c.top + dy) };
    put(doc, "artboards", withoutAgentKeys(cc) as Entity);
  }
}

/**
 * The stack a top-level node is drawn in. The canvas draws every frame, then every card (exploded parts included),
 * then every pinned panel, so each type is its own band; a step passes the next node of the same band (N2a).
 */
function stackBand(n: TopNode): string | null {
  if (n.kind === "section") return "section";
  const t = (n as { type?: unknown }).type;
  return t === "item" || t === "frame" || t === LIVE_PANEL_NODE_TYPE || t === CANVAS_CARD_NODE_TYPE ? String(t) : null;
}

/**
 * Move a card, frame, pinned panel or section within its own band: to the front or back of it, or one step past the
 * next node of the band. The new key sits between global neighbours, so it never ties with a node of another band.
 * A locked node does not move (as reorderInFrame); frame layers go through reorderInFrame. An end-of-band step writes nothing.
 */
export function reorder(doc: Y.Doc, id: string, where: "front" | "back" | "forward" | "backward", origin: OpOrigin): void {
  const all = topLevel(doc);
  const me = all.find((n) => n.id === id);
  if (!me) return;
  const band = stackBand(me);
  if (!band) throw new Error(`${id} is a frame layer; reorder it within its frame`);
  if (me.locked) throw new Error(`${id} is locked`);
  const stack = all.filter((n) => stackBand(n) === band);
  const i = stack.indexOf(me);
  const rest = stack.filter((n) => n !== me);
  const target =
    where === "front" ? rest.length : where === "back" ? 0 : where === "forward" ? Math.min(i + 1, rest.length) : Math.max(i - 1, 0);
  if (target === i || !rest.length) return;
  // Every other node in global order; the moved node lands right before `rest[target]`, or right after the band's last.
  const others = all.filter((n) => n !== me);
  const at = target < rest.length ? others.indexOf(rest[target]!) : others.indexOf(rest[target - 1]!) + 1;
  // No neighbour is an open end (null); a neighbour without a usable key (a legacy or broken snapshot) forces the rewrite.
  const keyOf = (n: TopNode | undefined) => (n === undefined ? null : typeof n.orderIndex === "string" && n.orderIndex ? n.orderIndex : undefined);
  const lo = keyOf(others[at - 1]);
  const hi = keyOf(others[at]);
  let key: string | null = null;
  try {
    key = lo !== undefined && hi !== undefined ? generateKeyBetween(lo, hi) : null;
  } catch {
    key = null;
  }
  tx(doc, origin, () => {
    if (key) patch(doc, nodeMap(doc, id), id, { orderIndex: key });
    else {
      // Two peers can mint the same key offline. Rewrite the whole stack so every key is unique again.
      const order = [...others.slice(0, at), me, ...others.slice(at)];
      const keys = generateNKeysBetween(null, null, order.length);
      order.forEach((n, k) => {
        if (n.orderIndex !== keys[k]) patch(doc, nodeMap(doc, n.id), n.id, { orderIndex: keys[k] });
      });
    }
    touch(doc);
  });
}

// ---------- read ----------

export type TopNode = (ItemNode | Section) & { kind: "item" | "section" };
/** Top-level nodes sorted back to front by orderIndex. */
export function topLevel(doc: Y.Doc): TopNode[] {
  const arts = values<ItemNode>(doc, "artboards").map((a) => ({ ...a, kind: "item" }) as TopNode);
  const secs = values<Section>(doc, "sections").map((s) => ({ ...s, kind: "section" }) as TopNode);
  return [...arts, ...secs].sort(byOrder);
}

/** Whole doc as plain JSON, one key per root map. */
export function snapshot(doc: Y.Doc): Record<string, unknown> {
  return { meta: root(doc, "meta").toJSON(), artboards: root(doc, "artboards").toJSON(), sections: root(doc, "sections").toJSON() };
}

/** Load a plain-JSON snapshot (shape of snapshot()) into a doc. */
export function loadSnapshot(doc: Y.Doc, snap: Record<string, any>, origin: OpOrigin = SERVER): void {
  tx(doc, origin, () => {
    for (const [name, entries] of Object.entries(snap)) {
      if (name !== "meta" && name !== "artboards" && name !== "sections") continue;
      const m = doc.getMap<any>(name);
      for (const [k, v] of Object.entries(entries ?? {})) {
        if (name === "meta" || v === null || typeof v !== "object") {
          m.set(k, v);
          continue;
        }
        const e = new Y.Map<unknown>();
        for (const [f, x] of Object.entries(v as Record<string, unknown>)) e.set(f, x);
        m.set(k, e);
      }
    }
  });
}

// ---------- placement (Morphic free-space search) ----------

type Box = { left: number; top: number; width: number; height: number };
export type Direction = "right" | "left" | "bottom" | "top";
export const PLACEMENT_GAP = 20;
const hits = (a: Box, b: Box, g: number) =>
  b.left < a.left + a.width + g && b.left + b.width > a.left - g && b.top < a.top + a.height + g && b.top + b.height > a.top - g;

/** World bounds (top-left box) of every node and section. */
export function obstacles(doc: Y.Doc, exclude: string[] = []): (Box & { id: string })[] {
  const all = [...values<Json>(doc, "artboards"), ...values<Json>(doc, "sections")];
  return all
    .filter((n) => !exclude.includes(n.id))
    .map((n) => {
      const w = n.width * (n.scaleX ?? 1),
        h = n.height * (n.scaleY ?? 1);
      return { id: n.id as string, left: n.left - w / 2, top: n.top - h / 2, width: w, height: h };
    });
}

/** Find a free top-left spot for a w x h box, starting at `start` and stepping past obstacles in `direction`. */
export function findPlacement(
  doc: Y.Doc,
  o: { start: { x: number; y: number }; width: number; height: number; direction?: Direction; exclude?: string[]; gap?: number },
): { x: number; y: number } {
  const dir = o.direction ?? "bottom",
    gap = o.gap ?? PLACEMENT_GAP;
  const c: Box = { left: o.start.x, top: o.start.y, width: o.width, height: o.height };
  const key = (b: Box) => (dir === "right" ? b.left : dir === "left" ? -b.left : dir === "bottom" ? b.top : -b.top);
  let obs = obstacles(doc, o.exclude)
    .filter((b) =>
      dir === "right"
        ? b.left + b.width >= c.left
        : dir === "left"
          ? b.left <= c.left + c.width
          : dir === "bottom"
            ? b.top + b.height >= c.top
            : b.top <= c.top + c.height,
    )
    .sort((a, b) => key(a) - key(b));
  for (let i = 0; i < 100; i++) {
    const inner: Box = { left: c.left + c.width / 4, top: c.top + c.height / 4, width: c.width / 2, height: c.height / 2 };
    const f = obs.findIndex((b) => hits(inner, b, gap));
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

/** No viewport (server, agents): start at the centre of all content, then search down. Returns a top-left. */
export function autoPlace(doc: Y.Doc, width: number, height: number, exclude: string[] = []): { x: number; y: number } {
  const obs = obstacles(doc, exclude);
  if (!obs.length) return { x: -width / 2, y: -height / 2 };
  const x0 = Math.min(...obs.map((b) => b.left)),
    x1 = Math.max(...obs.map((b) => b.left + b.width));
  const y0 = Math.min(...obs.map((b) => b.top)),
    y1 = Math.max(...obs.map((b) => b.top + b.height));
  return findPlacement(doc, { start: { x: (x0 + x1) / 2 - width / 2, y: (y0 + y1) / 2 - height / 2 }, width, height, exclude });
}

/** Node size placeItem would give this input (explicit width/height, else the card size of the cached media). */
export function placedSize(input: Pick<PlaceItemInput, "width" | "height" | "cache" | "display">): { width: number; height: number } {
  const card = cardSize(input.cache?.width ?? null, input.cache?.height ?? null);
  const width = Math.max(BEHAVIOUR.minNodeEdge, finite(input.width ?? card.cardWidth, "width"));
  const height = Math.max(BEHAVIOUR.minNodeEdge, finite(input.height ?? card.cardHeight, "height"));
  return input.display === "sheet" && width < SHEET_MIN_WIDTH
    ? { width: SHEET_MIN_WIDTH, height: height * (SHEET_MIN_WIDTH / width) }
    : { width, height };
}

/** Candidate lines per axis that findFreeCentre tries before it falls back to the right-most spot. */
const PLACEMENT_LINES = 64;

/**
 * The free centre nearest to `near` for a width x height box: its full bounds plus `gap` touch no node or section
 * (unlike findPlacement, which tests only the middle half of the box). Candidates are `near` and every position flush
 * against an obstacle edge on each axis; the nearest one that hits nothing wins. One always exists: past the
 * right-most obstacle.
 */
export function findFreeCentre(
  doc: Y.Doc,
  o: { near: { x: number; y: number }; width: number; height: number; gap?: number; exclude?: string[] },
): { x: number; y: number } {
  const gap = o.gap ?? PLACEMENT_GAP;
  const w = finite(o.width, "width"),
    h = finite(o.height, "height");
  const near = { x: finite(o.near.x, "x"), y: finite(o.near.y, "y") };
  const obs = obstacles(doc, o.exclude);
  const free = (cx: number, cy: number) => {
    const box: Box = { left: cx - w / 2, top: cy - h / 2, width: w, height: h };
    // hits() with gap g is a strict test, so boxes exactly `gap` apart count as free.
    return !obs.some((b) => hits(box, b, gap));
  };
  if (free(near.x, near.y)) return near;
  // Only the nearest lines are tried: every pair of all of them is quadratic in the obstacle count. A crowded canvas
  // falls through to the right-most spot below, which is always free (audit #75).
  const nearest = (v: number[], at: number) => [...new Set(v)].sort((a, b) => Math.abs(a - at) - Math.abs(b - at)).slice(0, PLACEMENT_LINES);
  const xs = nearest([near.x, ...obs.flatMap((b) => [b.left + b.width + gap + w / 2, b.left - gap - w / 2])], near.x);
  const ys = nearest([near.y, ...obs.flatMap((b) => [b.top + b.height + gap + h / 2, b.top - gap - h / 2])], near.y);
  const cands: { x: number; y: number; d: number }[] = [];
  for (const x of xs) for (const y of ys) cands.push({ x, y, d: (x - near.x) ** 2 + (y - near.y) ** 2 });
  cands.sort((a, b) => a.d - b.d);
  for (const c of cands) if (free(c.x, c.y)) return { x: c.x, y: c.y };
  // Unreachable: x past the right-most obstacle is always a candidate and always free.
  const right = Math.max(...obs.map((b) => b.left + b.width));
  return { x: right + gap + w / 2, y: near.y };
}

/** placeItem at the free spot nearest (input.x, input.y), so the new node overlaps no existing node. */
export function placeItemFree(doc: Y.Doc, input: PlaceItemInput, origin: OpOrigin, gap = PLACEMENT_GAP): string {
  const at = findFreeCentre(doc, { near: { x: input.x, y: input.y }, ...placedSize(input), gap });
  return placeItem(doc, { ...input, x: at.x, y: at.y }, origin);
}

/**
 * placeItemFree under a caller-chosen stable id (for example `slotNodeId(operationId, pick)`): when a node with that id
 * already exists nothing is written and `written` is false. The check and the write are one transaction, and two peers
 * that write the same id at once converge on one node (one key of the artboards map), so any number of retries or
 * tabs leave one node per id.
 */
export function placeItemOnce(doc: Y.Doc, id: string, input: PlaceItemInput, origin: OpOrigin, gap = PLACEMENT_GAP): { id: string; written: boolean } {
  if (!/^[A-Za-z0-9_:-]{1,100}$/.test(id)) throw new Error(`placeItemOnce: bad node id ${JSON.stringify(id)}`);
  return tx(doc, origin, () => {
    if (root(doc, "artboards").has(id) || root(doc, "sections").has(id)) return { id, written: false };
    const at = findFreeCentre(doc, { near: { x: input.x, y: input.y }, ...placedSize(input), gap });
    placeItemAs(doc, id, { ...input, x: at.x, y: at.y }, origin);
    return { id, written: true };
  });
}

/** True when a node or section with this id is on the canvas. */
export function hasNode(doc: Y.Doc, id: string): boolean {
  return root(doc, "artboards").has(id) || root(doc, "sections").has(id);
}

// ---------- undo ----------

/** Undo only this origin's edits (a human never undoes an agent's or the server's edit), one step per gesture. */
export function createUndoManager(doc: Y.Doc, origin: OpOrigin = LOCAL): Y.UndoManager {
  assertOrigin(origin);
  const um = new Y.UndoManager([root(doc, "artboards"), root(doc, "sections")], {
    trackedOrigins: new Set([origin]),
    captureTimeout: 500,
  });
  type Meta = { meta: Map<unknown, unknown> };
  const add = (item: Meta | undefined, recs: unknown) => {
    if (!item || !Array.isArray(recs) || !recs.length) return;
    item.meta.set(DETACH_META, [...((item.meta.get(DETACH_META) as DetachRecord[] | undefined) ?? []), ...recs]);
  };
  // A tracked transaction that detached: its records go on the step it joined (the UndoManager's own handler ran first).
  const onTx = (t: Y.Transaction) => {
    if (t.origin === origin && t.meta.has(DETACH_META)) add(um.undoStack.at(-1) as unknown as Meta | undefined, t.meta.get(DETACH_META));
  };
  // Undoing (or redoing) a recorded step makes the opposite step: it carries the same records.
  const onAdded = (e: { stackItem: Meta }) => {
    const from = (um as unknown as { currStackItem: Meta | null }).currStackItem;
    if (from && from !== e.stackItem) add(e.stackItem, from.meta.get(DETACH_META));
  };
  doc.on("afterTransaction", onTx);
  um.on("stack-item-added", onAdded as never);
  const destroy = um.destroy.bind(um);
  um.destroy = () => {
    doc.off("afterTransaction", onTx);
    um.off("stack-item-added", onAdded as never);
    destroy();
  };
  return um;
}

// ---------- clipboard ----------

export interface Clipboard {
  artboards: Json[];
  sections: Json[];
}

/** Plain-JSON copy of the given nodes plus the attached parts of item nodes. */
export function copyNodes(doc: Y.Doc, ids: string[]): Clipboard {
  const arts = values<Json>(doc, "artboards");
  const picked = new Set(ids);
  // A copied group brings every member (frames, cards, panels, detached parts too), then the picked items bring their
  // attached parts and the picked frames their layers.
  for (const a of arts) if (a.parentId && picked.has(a.parentId) && root(doc, "sections").has(a.parentId)) picked.add(a.id);
  for (const a of arts) if (a.parentId && picked.has(a.parentId) && a.type === "item" && !a.detachedFrom) picked.add(a.id);
  for (const a of arts) if (a.parentId && picked.has(a.parentId) && isNative(a)) picked.add(a.id);
  return JSON.parse(
    JSON.stringify({ artboards: arts.filter((a) => picked.has(a.id)), sections: values<Json>(doc, "sections").filter((s) => ids.includes(s.id)) }),
  ) as Clipboard;
}

export function clipCenter(c: Clipboard): { x: number; y: number } | null {
  const top = [...c.artboards, ...c.sections];
  if (!top.length) return null;
  const w = (n: Json) => n.width * (n.scaleX ?? 1),
    h = (n: Json) => n.height * (n.scaleY ?? 1);
  const l = Math.min(...top.map((n) => n.left - w(n) / 2)),
    r = Math.max(...top.map((n) => n.left + w(n) / 2));
  const t = Math.min(...top.map((n) => n.top - h(n) / 2)),
    b = Math.max(...top.map((n) => n.top + h(n) / 2));
  return { x: (l + r) / 2, y: (t + b) / 2 };
}

/** Insert a clip with fresh ids, shifted by (dx, dy), on top of the stack. Returns the new node ids. */
export function paste(doc: Y.Doc, clip: Clipboard, dx: number, dy: number, origin: OpOrigin): string[] {
  // As with Duplicate, a legacy body cannot be registered before the parent update.
  if ([...clip.sections, ...clip.artboards].some((node) => node.subdocGuid != null)) {
    throw new Error("Cannot paste a selection containing a legacy body");
  }
  const c: Clipboard = structuredClone(clip);
  // A generation placeholder is not pasted, and neither is anything under it (its parts would name a missing parent).
  const skipped = new Set(c.artboards.filter(generating).map((a) => a.id as string));
  for (let grew = skipped.size > 0; grew; ) {
    grew = false;
    for (const a of c.artboards) {
      if (skipped.has(a.id) || typeof a.parentId !== "string" || !skipped.has(a.parentId)) continue;
      skipped.add(a.id);
      grew = true;
    }
  }
  c.artboards = c.artboards.filter((a) => !skipped.has(a.id));
  const copies: SubdocCopy[] = [];
  const out = tx(doc, origin, () => {
    const ids = new Map<string, string>();
    const fresh = (old: string) => ids.get(old) ?? (ids.set(old, uuidv7()), ids.get(old)!);
    for (const e of [...c.sections, ...c.artboards]) fresh(e.id);
    const ref = (v: string | null | undefined) => (v ? (ids.get(v) ?? null) : null);
    const out: string[] = [];
    const top = [...c.sections.map((s) => ["sections", s] as const), ...c.artboards.map((a) => ["artboards", a] as const)].sort((x, y) =>
      x[1].orderIndex < y[1].orderIndex ? -1 : 1,
    );
    for (const [name, e] of top) {
      const n: Json = { ...e, id: fresh(e.id), left: clampWorld(e.left + dx), top: clampWorld(e.top + dy), orderIndex: nextOrderIndex(doc) };
      if (n.parentId) n.parentId = ref(n.parentId);
      // A pasted panel follows a pasted frame (review W2); an old long group name is cut to the cap (W4).
      if (Array.isArray(n.targetIds)) n.targetIds = n.targetIds.map((t: string) => ids.get(t) ?? t);
      if (name === "sections" && typeof n.name === "string") n.name = n.name.slice(0, GROUP_NAME_MAX);
      // Maker layer: a pasted frame is a new make.
      if (n.type === "frame") {
        n.makeId = null;
        delete n.sitePage;
      }
      // A frame layer copied without its frame has nowhere to go.
      if (isNative(n) && !n.parentId) continue;
      withoutAgentKeys(n);
      renewSubdocs(n, copies);
      put(doc, name, n as Entity);
      out.push(n.id);
    }
    touch(doc);
    return out;
  });
  notifyCopies(doc, copies);
  return out;
}

// ---------- live panels (wave 2 slice 2A) ----------

/** Default size of a pinned panel in world units (about the chat panel's width). */
export const LIVE_PANEL_SIZE = { width: 360, height: 300 } as const;

export interface PinLivePanelInput {
  libraryId: string;
  version: number;
  source: string;
  /** The frames the panel controls, set now and never changed (roadmap "Settled design" 4). */
  targetIds: string[];
  /** Node centre in world units. */
  x: number;
  y: number;
  width?: number;
  height?: number;
  name?: string;
  parentId?: string | null;
  state?: GenPanelState;
}

/**
 * Pin a finished generated panel on the canvas: one `live-panel` node in one transaction. Only final source is ever
 * written (never token deltas). The node is checked with LivePanelNodeSchema first, so a pin the sync gate would refuse
 * throws here instead. Returns the node id.
 */
export function pinLivePanel(doc: Y.Doc, input: PinLivePanelInput, origin: OpOrigin): string {
  finite(input.x, "x");
  finite(input.y, "y");
  const parentId = input.parentId ?? null;
  if (parentId !== null && !root(doc, "sections").has(parentId)) throw new Error(`pinLivePanel: parent ${parentId} is not a section`);
  const node: LivePanelNode = LivePanelNodeSchema.parse({
    id: uuidv7(),
    type: LIVE_PANEL_NODE_TYPE,
    name: (input.name ?? "Generated panel").slice(0, 200),
    orderIndex: nextOrderIndex(doc),
    parentId,
    left: input.x,
    top: input.y,
    width: input.width ?? LIVE_PANEL_SIZE.width,
    height: input.height ?? LIVE_PANEL_SIZE.height,
    scaleX: 1,
    scaleY: 1,
    angle: 0,
    visible: true,
    locked: false,
    libraryId: input.libraryId,
    version: input.version,
    source: input.source,
    targetIds: [...new Set(input.targetIds)],
    state: input.state ?? {},
  });
  return tx(doc, origin, () => {
    put(doc, "artboards", node as unknown as Entity);
    touch(doc);
    return node.id;
  });
}

/** Every live panel, back to front. Item and maker lists never include them. */
export function listLivePanels(doc: Y.Doc): LivePanelNode[] {
  return values<LivePanelNode & Entity>(doc, "artboards")
    .filter((n) => n.type === LIVE_PANEL_NODE_TYPE)
    .sort(byOrder) as LivePanelNode[];
}

export function getLivePanel(doc: Y.Doc, id: string): LivePanelNode | null {
  const n = get<Json>(doc, "artboards", id);
  return n?.type === LIVE_PANEL_NODE_TYPE ? (n as LivePanelNode) : null;
}

/**
 * Change a pinned panel's shared state: `patch` keys are set (undefined deletes one). The whole map is checked with
 * GenPanelStateSchema and written as one value, so two peers that change state at once end with one of the two maps.
 * A locked panel keeps its state. Returns false when nothing changed.
 */
export function setLivePanelState(doc: Y.Doc, id: string, patchState: Record<string, GenPanelState[string] | undefined>, origin: OpOrigin): boolean {
  const n = getLivePanel(doc, id);
  if (!n) throw new Error(`live panel ${id} not found`);
  if (n.locked) return false;
  const next: Record<string, unknown> = { ...n.state };
  for (const [k, v] of Object.entries(patchState)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  const state = GenPanelStateSchema.parse(next);
  if (JSON.stringify(state) === JSON.stringify(n.state)) return false;
  tx(doc, origin, () => {
    patch(doc, "artboards", id, { state });
    touch(doc);
  });
  return true;
}

/** A panel's targets split into the ones still on the canvas and the ones deleted since the pin. */
export function livePanelTargets(doc: Y.Doc, id: string): { live: string[]; missing: string[] } {
  const n = getLivePanel(doc, id);
  if (!n) return { live: [], missing: [] };
  const art = root(doc, "artboards");
  return { live: n.targetIds.filter((t) => art.has(t)), missing: n.targetIds.filter((t) => !art.has(t)) };
}
