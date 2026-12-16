/**
 * Maker layer canvas ops (contract: docs/CONTRACT.md "Maker layer"). Core by the integrator; owner Maker-A from here.
 * Frames and native nodes (text, layer, shape, swatch) live in `artboards` beside item nodes. Every op is one
 * transaction with a checked origin; agent callers pass `agent:<name>` and the op stamps `createdBy`.
 * Positions in these inputs are frame-local px (0,0 = frame top-left); stored values are world centres.
 */
import type * as Y from "yjs";
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import {
  CanvasItemNodeSchema,
  FRAME_CHILDREN_MAX,
  FRAME_NEW_FILL,
  FrameNodeSchema,
  HexSchema,
  MULTI_FRAME_MAKE_TYPES,
  MotionDurationSchema,
  MotionFpsSchema,
  NodeAnimSchema,
  ShotPatchSchema,
  isNativeNodeType,
  LayerNodeSchema,
  STYLE_KEYS,
  ShapeNodeSchema,
  StylePatchSchema,
  SwatchNodeSchema,
  TextNodeSchema,
  WORLD_LIMIT,
  framePreset,
  type CanvasItemNode,
  type FrameNode,
  type LayerNode,
  type MakeType,
  type MediaRef,
  type NodeAnim,
  type ShotPatch,
  type ItemKind,
  type NativeNode,
  type PickRole,
  type ShapeNode,
  type StylePatch,
  type SwatchNode,
  type TextNode,
} from "@stash/schema";
import { uuidv7 } from "./ids.ts";
import { liveGroupOf, refitGroupsOf } from "./group-bounds.ts";
import { FRAME_DUPLICATE_GAP, cleanParts, docInternals, frameChildIds, isSitePageView, nextOrderIndex, obstacles, root, type OpOrigin } from "./ops.ts";

const { tx, patch, get, put, values, touch } = docInternals;
type Json = Record<string, any>;

const stamp = (origin: OpOrigin) => (origin.startsWith("agent:") ? { createdBy: origin } : {});

export interface CreateFrameInput {
  /** W2-5b: a caller-chosen id (a make was made for it first), so frame and make link land in one undo step. */
  id?: string;
  makeType: MakeType;
  presetId?: string;
  width?: number;
  height?: number;
  name?: string;
  background?: string | null;
  /** World centre. */
  x: number;
  y: number;
  parentId?: string | null;
  page?: number;
  makeId?: string | null;
  /** A page view's page path (site frames only); see showSitePages. */
  sitePage?: string;
}

/** A frame from a preset (its size) or a custom size. Returns the frame id. */
export function createFrame(doc: Y.Doc, input: CreateFrameInput, origin: OpOrigin): string {
  const preset = input.presetId && input.presetId !== "custom" ? framePreset(input.presetId) : undefined;
  if (input.presetId && input.presetId !== "custom" && !preset) throw new Error(`unknown frame preset ${input.presetId}`);
  if (preset && preset.makeType !== input.makeType) throw new Error(`preset ${preset.id} is for ${preset.makeType}, not ${input.makeType}`);
  const width = input.width ?? preset?.width;
  const height = input.height ?? preset?.height;
  if (!width || !height) throw new Error("createFrame: a preset or width and height are required");
  return tx(doc, origin, () => {
    if (input.parentId && !get(doc, "sections", input.parentId)) throw new Error(`frame parent ${input.parentId} is not a section`);
    if (input.id !== undefined && (get(doc, "artboards", input.id) || get(doc, "sections", input.id))) throw new Error(`node ${input.id} already exists`);
    const frame: FrameNode = FrameNodeSchema.parse({
      id: input.id ?? uuidv7(),
      type: "frame",
      name: input.name ?? preset?.label ?? "Frame",
      orderIndex: nextOrderIndex(doc),
      parentId: input.parentId ?? null,
      left: input.x,
      top: input.y,
      width,
      height,
      scaleX: 1,
      scaleY: 1,
      angle: 0,
      visible: true,
      locked: false,
      makeType: input.makeType,
      presetId: preset?.id ?? "custom",
      // Verify R2: a new frame always has a fill of its own, so canvas and export agree; only older frames are null.
      background: input.background ?? FRAME_NEW_FILL,
      makeId: input.makeId ?? null,
      page: input.page ?? 0,
      ...(input.sitePage !== undefined ? { sitePage: input.sitePage } : {}),
      ...(preset?.device ? { device: preset.device } : {}),
      ...stamp(origin),
    });
    put(doc, "artboards", frame as Json & { id: string });
    touch(doc);
    return frame.id;
  });
}

export function getFrame(doc: Y.Doc, id: string): FrameNode | null {
  const n = get<Json>(doc, "artboards", id);
  return n?.type === "frame" ? (n as FrameNode) : null;
}

/** Every frame, back to front. */
export function listFrames(doc: Y.Doc): FrameNode[] {
  return values<Json>(doc, "artboards")
    .filter((n) => n.type === "frame")
    .sort((a, b) => (a.orderIndex < b.orderIndex ? -1 : a.orderIndex > b.orderIndex ? 1 : a.id < b.id ? -1 : 1)) as FrameNode[];
}

/** A frame's native nodes, back to front. Nodes whose frame is gone are never returned. */
export function frameChildren(doc: Y.Doc, frameId: string): NativeNode[] {
  return frameChildIds(doc, frameId).map((id) => get<NativeNode>(doc, "artboards", id)!);
}

/** Frame-local top-left (x, y) + size -> world centre. */
export function toWorld(frame: Pick<FrameNode, "left" | "top" | "width" | "height">, x: number, y: number, w: number, h: number) {
  return { left: frame.left - frame.width / 2 + x + w / 2, top: frame.top - frame.height / 2 + y + h / 2 };
}

interface ChildBox {
  frameId: string;
  /** Frame-local top-left px; default 0,0. */
  x?: number;
  y?: number;
  width: number;
  height: number;
  name?: string;
  /** A caller-chosen id (a maker plan's stable slot id); refused when a node already has it. Default: a new UUIDv7. */
  id?: string;
}

function addChild<T extends NativeNode>(
  doc: Y.Doc,
  box: ChildBox,
  fields: Omit<T, "id" | "name" | "orderIndex" | "parentId" | "left" | "top" | "width" | "height" | "scaleX" | "scaleY" | "angle" | "visible" | "locked">,
  schema: { parse(v: unknown): T },
  origin: OpOrigin,
): string {
  return tx(doc, origin, () => {
    const frame = getFrame(doc, box.frameId);
    if (!frame) throw new Error(`frame ${box.frameId} not found`);
    if (isSitePageView(frame)) throw new Error(`frame ${frame.id} is a page view; it takes no layers`);
    if (frameChildIds(doc, frame.id).length >= FRAME_CHILDREN_MAX) throw new Error(`frame ${frame.id} is full (${FRAME_CHILDREN_MAX} nodes)`);
    if (box.id !== undefined && (get(doc, "artboards", box.id) || get(doc, "sections", box.id))) throw new Error(`node ${box.id} already exists`);
    const at = toWorld(frame, box.x ?? 0, box.y ?? 0, box.width, box.height);
    const node = schema.parse({
      id: box.id ?? uuidv7(),
      name: box.name ?? String(fields.type),
      orderIndex: nextOrderIndex(doc),
      parentId: frame.id,
      ...at,
      width: box.width,
      height: box.height,
      scaleX: 1,
      scaleY: 1,
      angle: 0,
      visible: true,
      locked: false,
      ...fields,
      ...stamp(origin),
    });
    put(doc, "artboards", node as Json & { id: string });
    touch(doc);
    return node.id;
  });
}

export const TEXT_DEFAULTS = {
  fontFamily: "Inter Variable",
  fontItemId: null,
  fontSize: 48,
  fontWeight: 500,
  fontStyle: "normal",
  lineHeight: 1.2,
  letterSpacing: 0,
  color: "#fdfdfd",
  align: "left",
} as const satisfies Partial<TextNode>;

export function addText(doc: Y.Doc, input: ChildBox & { text: string; style?: StylePatch }, origin: OpOrigin): string {
  const style = pickStyle("text", input.style ?? {});
  const color = defaultTextColor(getFrame(doc, input.frameId)?.background ?? null);
  return addChild<TextNode>(doc, { ...input, name: input.name ?? input.text.slice(0, 40) }, { type: "text", text: input.text, ...TEXT_DEFAULTS, color, ...style } as never, TextNodeSchema, origin);
}
/**
 * The colour of new text with no colour of its own, for the agent and the toolbar alike (3z BLOCK 1, verify R2/R11):
 * off-white or near-black, whichever has the higher WCAG contrast with the frame's fill. A `#RRGGBBAA` fill is
 * composited over white first (the export page under it). A frame with no fill (an older document, drawn on the dark
 * canvas gray) keeps the old off-white default.
 */
export function defaultTextColor(background: string | null): string {
  if (!background || !/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(background)) return TEXT_DEFAULTS.color;
  const a = background.length === 9 ? parseInt(background.slice(7), 16) / 255 : 1;
  const over = [1, 3, 5].map((i) => Math.round(parseInt(background.slice(i, i + 2), 16) * a + 255 * (1 - a)));
  const solid = "#" + over.map((v) => v.toString(16).padStart(2, "0")).join("");
  return contrast("#fdfdfd", solid) >= contrast("#0e0e0e", solid) ? "#fdfdfd" : "#0e0e0e";
}

export function addLayer(
  doc: Y.Doc,
  input: ChildBox & {
    itemId: string;
    itemKind: ItemKind;
    part?: string | null;
    media: MediaRef;
    mediaKind: "image" | "video";
    fit?: "cover" | "contain" | "fill";
    role?: PickRole | null;
    /** The item the layer names. When given, the layer must be bound to it (layerBindingProblem) or the op throws. */
    item?: LayerSourceItem;
  },
  origin: OpOrigin,
): string {
  if (input.item) {
    const problem = layerBindingProblem({ itemId: input.itemId, itemKind: input.itemKind, part: input.part ?? null, media: input.media, mediaKind: input.mediaKind }, input.item);
    if (problem) throw new Error(problem);
  }
  return addChild<LayerNode>(
    doc,
    input,
    { type: "layer", itemId: input.itemId, itemKind: input.itemKind, part: input.part ?? null, media: input.media, mediaKind: input.mediaKind, fit: input.fit ?? "cover", role: input.role ?? null } as never,
    LayerNodeSchema,
    origin,
  );
}

export function addShape(doc: Y.Doc, input: ChildBox & { shape: ShapeNode["shape"]; style?: StylePatch }, origin: OpOrigin): string {
  const style = pickStyle("shape", input.style ?? {});
  return addChild<ShapeNode>(doc, input, { type: "shape", shape: input.shape, fill: "#2f2f2f", stroke: null, strokeWidth: 0, radius: 0, ...style } as never, ShapeNodeSchema, origin);
}

export function addSwatch(doc: Y.Doc, input: ChildBox & { hex: string; label?: string | null; swatchRole?: string | null }, origin: OpOrigin): string {
  return addChild<SwatchNode>(doc, input, { type: "swatch", hex: input.hex, label: input.label ?? null, swatchRole: input.swatchRole ?? null } as never, SwatchNodeSchema, origin);
}

/** Keys of `style` valid for a node type; throws on a key that is not. */
function pickStyle(type: keyof typeof STYLE_KEYS, style: StylePatch): Record<string, unknown> {
  const parsed = StylePatchSchema.parse(style);
  const allowed = STYLE_KEYS[type];
  for (const k of Object.keys(parsed)) if (!allowed.includes(k)) throw new Error(`style key ${k} does not apply to a ${type} node`);
  return parsed;
}

const NODE_SCHEMA = { frame: FrameNodeSchema, text: TextNodeSchema, layer: LayerNodeSchema, shape: ShapeNodeSchema, swatch: SwatchNodeSchema } as const;

/** Patch style keys on frames and native nodes; every key must apply to every node's type. Locked nodes stay. */
export function setStyle(doc: Y.Doc, ids: string[], style: StylePatch, origin: OpOrigin): string[] {
  return tx(doc, origin, () => {
    // Validate every node first and write after: a yjs transaction does not roll back on a throw, so a bad id late in
    // the list must not leave the earlier nodes patched.
    const plan: { id: string; fields: Record<string, unknown> }[] = [];
    for (const id of ids) {
      const n = get<Json>(doc, "artboards", id);
      if (!n || !(n.type in NODE_SCHEMA)) throw new Error(`node ${id} is not a frame or frame layer`);
      if (n.locked) continue;
      const fields = pickStyle(n.type as keyof typeof STYLE_KEYS, style);
      NODE_SCHEMA[n.type as keyof typeof NODE_SCHEMA].parse({ ...n, ...fields });
      plan.push({ id, fields });
    }
    for (const { id, fields } of plan) patch(doc, "artboards", id, fields);
    if (plan.length) touch(doc);
    return plan.map((p) => p.id);
  });
}

/**
 * A refusal for acting on a page view. It names no owner frame: only the make's own record (SiteState.frameId) says
 * which frame owns the site, and a refusal is made without reading it (fix batch W1).
 */
export function sitePageViewRefusal(view: Pick<FrameNode, "id">): string {
  return `frame ${view.id} is a page view of a site, not the site's own frame: select or use the site's own frame`;
}

/**
 * "Show all pages" (S3a-2a decision 2): one page-view frame for each page of the owner's site make that has none yet
 * (index stays on the owner). Views go right of the owner, top-aligned, at its size, named by page title, each past
 * every obstacle and the views before it. A path that already has a view of this make (from any client) is skipped.
 * One transaction, so one local undo step; refused with nothing written when a view would leave the world.
 * Returns the new frame ids.
 */
export function showSitePages(doc: Y.Doc, ownerId: string, pages: readonly { path: string; title: string }[], origin: OpOrigin): string[] {
  const owner = getFrame(doc, ownerId);
  if (!owner) throw new Error(`frame ${ownerId} not found`);
  if (isSitePageView(owner)) throw new Error(`frame ${ownerId} is a page view; select its site owner`);
  if (owner.makeType !== "site" || !owner.makeId) throw new Error(`frame ${ownerId} has no site make`);
  const shown = new Set(listFrames(doc).filter((f) => isSitePageView(f) && f.makeId === owner.makeId).map((f) => f.sitePage));
  const missing = pages.filter((p, i) => p.path !== "index" && !shown.has(p.path) && pages.findIndex((q) => q.path === p.path) === i);
  if (!missing.length) return [];
  // The owner's own section is where the views go, not an obstacle. A group a peer deleted reads as none (review BLOCK 2).
  const group = liveGroupOf(doc, owner.parentId);
  const obs = obstacles(doc, group ? [group] : []);
  const hit = (l: number, t: number) => (b: { left: number; top: number; width: number; height: number }) =>
    l < b.left + b.width + FRAME_DUPLICATE_GAP && b.left < l + owner.width + FRAME_DUPLICATE_GAP && t < b.top + b.height && b.top < t + owner.height;
  const top = owner.top - owner.height / 2;
  let left = owner.left + owner.width / 2 + FRAME_DUPLICATE_GAP;
  const spots = missing.map(() => {
    for (let b = obs.find(hit(left, top)); b; b = obs.find(hit(left, top))) left = b.left + b.width + FRAME_DUPLICATE_GAP;
    // The full box on all four sides (fix batch W5): the owner's centre is in the world, its edges may not be.
    if (left < -WORLD_LIMIT || left + owner.width > WORLD_LIMIT || top < -WORLD_LIMIT || top + owner.height > WORLD_LIMIT) {
      throw new Error("no room right of the site frame for its page views");
    }
    const spot = { left, top, width: owner.width, height: owner.height };
    obs.push({ id: "", ...spot });
    left += owner.width + FRAME_DUPLICATE_GAP;
    return spot;
  });
  return tx(doc, origin, () => {
    const ids = missing.map((p, i) =>
      createFrame(
        doc,
        {
          makeType: "site",
          presetId: owner.presetId,
          width: owner.width,
          height: owner.height,
          name: p.title.slice(0, 200),
          background: owner.background,
          x: spots[i]!.left + owner.width / 2,
          y: owner.top,
          parentId: group,
          makeId: owner.makeId,
          sitePage: p.path,
        },
        origin,
      ),
    );
    // The views join the owner's group: an auto-fit group grows to hold them.
    refitGroupsOf(doc, ids);
    return ids;
  });
}

/** Link a frame to its make record (set once on first export or save). A page view is never rebound (S3a-2a B1). */
export function setFrameMake(doc: Y.Doc, frameId: string, makeId: string, origin: OpOrigin): void {
  tx(doc, origin, () => {
    const frame = getFrame(doc, frameId);
    if (!frame) throw new Error(`frame ${frameId} not found`);
    if (isSitePageView(frame)) throw new Error(`frame ${frameId} is a page view; it links to no make`);
    patch(doc, "artboards", frameId, { makeId });
    touch(doc);
  });
}

// ---------- editing (Maker-A) ----------

/** Visible frames whose box holds the world point, front-most first. Locked frames are skipped. */
export function framesAt(doc: Y.Doc, x: number, y: number): FrameNode[] {
  return listFrames(doc)
    .filter((f) => f.visible !== false && !f.locked && Math.abs(x - f.left) <= f.width / 2 && Math.abs(y - f.top) <= f.height / 2)
    .reverse();
}

/** The front-most unlocked frame under a world point, or null. */
export const frameAt = (doc: Y.Doc, x: number, y: number): FrameNode | null => framesAt(doc, x, y)[0] ?? null;

/**
 * Give a frame a preset of its make type (or a custom size), keeping its top-left corner where it is so its layers
 * do not move. Locked frames stay. One transaction.
 */
export function resizeFrame(doc: Y.Doc, frameId: string, size: { presetId?: string; width?: number; height?: number }, origin: OpOrigin): void {
  const frame = getFrame(doc, frameId);
  if (!frame) throw new Error(`frame ${frameId} not found`);
  if (frame.locked) return;
  const preset = size.presetId && size.presetId !== "custom" ? framePreset(size.presetId) : undefined;
  if (size.presetId && size.presetId !== "custom" && !preset) throw new Error(`unknown frame preset ${size.presetId}`);
  if (preset && preset.makeType !== frame.makeType) throw new Error(`preset ${preset.id} is for ${preset.makeType}, not ${frame.makeType}`);
  const width = Math.round(size.width ?? preset?.width ?? frame.width);
  const height = Math.round(size.height ?? preset?.height ?? frame.height);
  const next = FrameNodeSchema.parse({
    ...frame,
    width,
    height,
    left: frame.left - frame.width / 2 + width / 2,
    top: frame.top - frame.height / 2 + height / 2,
    presetId: preset?.id ?? "custom",
  });
  // An app screen's device follows its preset; a custom size keeps the device it had.
  const device = preset ? preset.device : frame.device;
  tx(doc, origin, () => {
    patch(doc, "artboards", frameId, { width: next.width, height: next.height, left: next.left, top: next.top, presetId: next.presetId, device });
    refitGroupsOf(doc, [frameId]);
    touch(doc);
  });
}

/** Replace a text node's text (one transaction, so one undo step). An auto name follows the text. */
export function setText(doc: Y.Doc, id: string, text: string, origin: OpOrigin): void {
  const n = get<Json>(doc, "artboards", id);
  if (!n || n.type !== "text") throw new Error(`text node ${id} not found`);
  if (n.locked) return;
  const next = TextNodeSchema.parse({ ...n, text });
  tx(doc, origin, () => {
    const autoName = n.name === String(n.text).slice(0, 40) || n.name === "text";
    patch(doc, "artboards", id, { text: next.text, ...(autoName ? { name: next.text.slice(0, 40) || "Text" } : {}) });
    touch(doc);
  });
}

/** The still slot of a storyboard shot (frame-still.ts STILL_SLOT; repeated here because frame-still imports this file). */
const STILL_SLOT_NAME = "sb.still";

/**
 * Why node `id` may not have its words ("text"), picture ("layer") or stacking order ("order") changed in place, or null when it may
 * (W2-5a). Structural only: who may edit (own, selected, frame grant) is agentEditRefusal's job. Refused: a node that
 * is not that kind, a running generation, a locked node or a node of a locked frame, a layer of a site page view or a
 * built site (change_site edits those; a picture also refuses any site frame), a video layer, and a storyboard shot's
 * `sb.still` slot (setShotStill sets it).
 */
export function layerEditProblem(doc: Y.Doc, id: string, want: "text" | "layer" | "order"): string | null {
  const n = get<Json>(doc, "artboards", id);
  if (!n) return `node ${id} not found`;
  if (n.genJobId != null || n.genStatus === "initiated") return `node ${id} is still being generated; wait for it to finish`;
  if (want === "order") {
    if (!isNativeNodeType(n.type)) return `node ${id} is not a frame layer`;
  } else if (n.type !== want) {
    if (want === "text" && n.type === "frame" && n.makeType === "storyboard") return `node ${id} is a storyboard shot frame; its caption is a shot field, not a text layer`;
    return `node ${id} is a ${String(n.type)} node, not ${want === "text" ? "a text layer" : "an image layer"}`;
  }
  if (want === "layer" && n.mediaKind !== "image") return `layer ${id} draws a video; only image layers take a new picture`;
  if (n.locked === true) return `node ${id} is locked`;
  const frame = typeof n.parentId === "string" ? getFrame(doc, n.parentId) : null;
  if (!frame) return `node ${id} has no frame`;
  if (frame.locked) return `node ${id} is in locked frame ${frame.id}`;
  const built = frame.makeType === "site" && typeof frame.makeId === "string";
  if (isSitePageView(frame) || built || (want === "layer" && frame.makeType === "site")) {
    return `node ${id} is in ${built ? "built site" : "site"} frame ${frame.id}; change a site with change_site`;
  }
  if (want === "layer" && frame.makeType === "storyboard" && frame.makeId !== null && String(n.name).startsWith(STILL_SLOT_NAME)) {
    return `layer ${id} is the still of storyboard shot ${frame.id}; set a shot's still with the ShotStillPicker panel or a generated picture for that frame`;
  }
  return null;
}

/**
 * Give image layer `id` another picture in place (W2-5a): a library or user item, or a part of one, by the rule of
 * add_layer (`layerSourceFor`: local media only, image only) and never a raw `.svg` file (its `.svg.png` render is
 * fine). The binding changes (itemId, itemKind, part, media, mediaKind); id, frame, box, stack order, fit, role, style,
 * name and animation stay. A layer that came from a card still carries the card's draw cache and part list: `card`
 * (built by the caller with the placement rule, which needs the item's colours and the media URL scope) replaces both,
 * and a layer with a cache is refused without it. All binding keys (and the card draw) are written every time, even
 * when unchanged, so two peers replacing the same layer converge on one whole binding. Checked first
 * (layerEditProblem, layerBindingProblem, the layer and cache schemas), written in one transaction with `origin`.
 */
export function replaceLayerItem(
  doc: Y.Doc,
  id: string,
  input: { item: LayerSourceItem; part?: string | null; card?: { cache: CanvasItemNode["cache"]; parts?: readonly string[] } },
  origin: OpOrigin,
): { nodeId: string; before: { itemId: string; part: string | null }; after: { itemId: string; part: string | null } } {
  const problem = layerEditProblem(doc, id, "layer");
  if (problem) throw new Error(problem);
  const n = get<Json>(doc, "artboards", id)!;
  const src = layerSourceFor(input.item, input.part ?? null);
  if (typeof src === "string") throw new Error(src);
  if (src.mediaKind !== "image") throw new Error(`${input.item.id}${src.part ? ` ${src.part}` : ""} draws a video; an image layer takes a picture`);
  if ("path" in src.media && /\.svg$/i.test(src.media.path)) throw new Error(`${input.item.id}${src.part ? ` ${src.part}` : ""} is a raw SVG file; a layer draws its rendered .svg.png`);
  const binding = { itemId: input.item.id, itemKind: input.item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind };
  const bound = layerBindingProblem(binding, input.item);
  if (bound) throw new Error(bound);
  const carded = n.cache !== undefined;
  if (carded && !input.card) throw new Error(`layer ${id} came from a card and keeps its card draw; give the new item's card draw too`);
  const cache = carded ? CanvasItemNodeSchema.shape.cache.parse(input.card!.cache) : null;
  LayerNodeSchema.parse({ ...n, ...binding });
  tx(doc, origin, () => {
    const m = root(doc, "artboards").get(id) as Y.Map<unknown>;
    for (const [k, v] of Object.entries(binding)) m.set(k, v);
    if (cache) m.set("cache", { ...cache, ...(cache.colors ? { colors: [...cache.colors] } : {}) });
    if (carded && m.has("parts")) m.set("parts", cleanParts(input.card!.parts));
    touch(doc);
  });
  return { nodeId: id, before: { itemId: String(n.itemId), part: (n.part as string | null) ?? null }, after: { itemId: binding.itemId, part: binding.part } };
}

/** Move a frame layer within its frame's stack. A locked layer stays. */
export function reorderInFrame(doc: Y.Doc, id: string, where: "front" | "back" | "forward" | "backward" | { side: "above" | "below"; siblingId: string }, origin: OpOrigin): void {
  const n = get<Json>(doc, "artboards", id);
  if (!n || typeof n.parentId !== "string" || !getFrame(doc, n.parentId)) throw new Error(`${id} is not a frame layer`);
  if (n.locked) throw new Error(`layer ${id} is locked`);
  const all = frameChildIds(doc, n.parentId).map((cid) => ({ id: cid, orderIndex: get<Json>(doc, "artboards", cid)!.orderIndex as string }));
  const i = all.findIndex((c) => c.id === id);
  const rest = all.filter((c) => c.id !== id);
  let target: number;
  if (typeof where === "object") {
    const sibling = rest.findIndex((c) => c.id === where.siblingId);
    if (sibling < 0) throw new Error(`choose a different sibling layer in frame ${n.parentId}`);
    target = sibling + (where.side === "above" ? 1 : 0);
  } else {
    target = where === "front" ? rest.length : where === "back" ? 0 : where === "forward" ? Math.min(i + 1, rest.length) : Math.max(i - 1, 0);
  }
  if (target === i) return;
  const before = rest[target - 1]?.orderIndex ?? null;
  const after = rest[target]?.orderIndex ?? null;
  let key: string | null = null;
  try {
    key = generateKeyBetween(before, after);
  } catch {
    key = null;
  }
  tx(doc, origin, () => {
    if (key) patch(doc, "artboards", id, { orderIndex: key });
    else {
      // Tied or malformed keys (two peers minted the same key offline): give the whole stack fresh keys in the wanted order.
      const order = [...rest.slice(0, target).map((c) => c.id), id, ...rest.slice(target).map((c) => c.id)];
      const keys = generateNKeysBetween(null, null, order.length);
      order.forEach((cid, k) => patch(doc, "artboards", cid, { orderIndex: keys[k]! }));
    }
    touch(doc);
  });
}

// ---------- layout ----------

export const FRAME_LAYOUTS = ["stack-vertical", "stack-horizontal", "grid", "center", "background-cover"] as const;
export type FrameLayout = (typeof FRAME_LAYOUTS)[number];
export interface LayoutOptions {
  gap?: number;
  padding?: number;
  /** Only these children (default: every visible, unlocked child). */
  nodeIds?: string[];
}

type Box = { x: number; y: number; w: number; h: number };
/** Scale (w, h) down to fit (maxW, maxH), keeping the aspect. Never scales up. */
const fitInto = (w: number, h: number, maxW: number, maxH: number) => {
  const k = Math.min(1, maxW / w, maxH / h);
  return { w: Math.max(1, w * k), h: Math.max(1, h * k) };
};

/** Frame-local boxes for `nodes` under `layout`. Pure; exported for tests and the board panel preview. */
export function layoutBoxes(frame: Pick<FrameNode, "width" | "height">, nodes: Pick<NativeNode, "id" | "type" | "width" | "height">[], layout: FrameLayout, gap: number, padding: number): Map<string, Box> {
  const out = new Map<string, Box>();
  const innerW = Math.max(1, frame.width - 2 * padding);
  const innerH = Math.max(1, frame.height - 2 * padding);
  if (layout === "background-cover") {
    const bg = nodes.find((n) => n.type === "layer") ?? nodes[0];
    if (bg) out.set(bg.id, { x: 0, y: 0, w: frame.width, h: frame.height });
    return out;
  }
  if (layout === "center") {
    for (const n of nodes) {
      const s = fitInto(n.width, n.height, innerW, innerH);
      out.set(n.id, { x: (frame.width - s.w) / 2, y: (frame.height - s.h) / 2, ...s });
    }
    return out;
  }
  if (layout === "stack-vertical") {
    const sizes = nodes.map((n) => (n.type === "text" ? { w: innerW, h: n.height } : fitInto(n.width, n.height, innerW, innerH)));
    const total = sizes.reduce((a, s) => a + s.h, 0) + gap * Math.max(0, nodes.length - 1);
    let y = padding + Math.max(0, (innerH - total) / 2);
    nodes.forEach((n, i) => {
      const s = sizes[i]!;
      out.set(n.id, { x: padding + (innerW - s.w) / 2, y, ...s });
      y += s.h + gap;
    });
    return out;
  }
  if (layout === "stack-horizontal") {
    const count = Math.max(1, nodes.length);
    const slot = (innerW - gap * (count - 1)) / count;
    const sizes = nodes.map((n) => (n.type === "text" ? { w: Math.max(1, slot), h: n.height } : fitInto(n.width, n.height, Math.max(1, slot), innerH)));
    const total = sizes.reduce((a, s) => a + s.w, 0) + gap * (count - 1);
    let x = padding + Math.max(0, (innerW - total) / 2);
    nodes.forEach((n, i) => {
      const s = sizes[i]!;
      out.set(n.id, { x, y: padding + (innerH - s.h) / 2, ...s });
      x += s.w + gap;
    });
    return out;
  }
  // grid: as square as the count allows, each node fitted and centred in its cell
  const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length)));
  const rows = Math.max(1, Math.ceil(nodes.length / cols));
  const cw = Math.max(1, (innerW - gap * (cols - 1)) / cols);
  const ch = Math.max(1, (innerH - gap * (rows - 1)) / rows);
  nodes.forEach((n, i) => {
    const s = n.type === "text" ? { w: cw, h: Math.min(n.height, ch) } : fitInto(n.width, n.height, cw, ch);
    const c = i % cols,
      r = Math.floor(i / cols);
    out.set(n.id, { x: padding + c * (cw + gap) + (cw - s.w) / 2, y: padding + r * (ch + gap) + (ch - s.h) / 2, ...s });
  });
  return out;
}

/**
 * Arrange a frame's layers. Stacks keep the current reading order (top to bottom, left to right); the grid follows it
 * row by row; background-cover stretches the back-most layer (an image or video) over the whole frame and sends it
 * to the back. Locked and hidden layers stay. Returns the ids it moved. One transaction.
 */
export function layoutFrame(doc: Y.Doc, frameId: string, layout: FrameLayout, opts: LayoutOptions, origin: OpOrigin): string[] {
  const frame = getFrame(doc, frameId);
  if (!frame) throw new Error(`frame ${frameId} not found`);
  if (frame.locked) throw new Error(`frame ${frameId} is locked`);
  // Defaults scale with the frame: 3% gap and 6% padding of its short side (32 and 64 on a 1080 frame).
  const short = Math.min(frame.width, frame.height);
  const gap = opts.gap ?? Math.round(short * 0.03);
  const padding = opts.padding ?? Math.round(short * 0.06);
  const wanted = opts.nodeIds ? new Set(opts.nodeIds) : null;
  const kids = frameChildren(doc, frameId).filter((n) => !n.locked && n.visible !== false && (!wanted || wanted.has(n.id)));
  const ordered =
    layout === "background-cover"
      ? [...kids.filter((n) => n.type === "layer" && n.role === "background"), ...kids.filter((n) => n.type === "layer"), ...kids]
      : [...kids].sort((a, b) => (layout === "stack-horizontal" ? a.left - b.left || a.top - b.top : a.top - b.top || a.left - b.left));
  const boxes = layoutBoxes(frame, ordered, layout, gap, padding);
  return tx(doc, origin, () => {
    const moved: string[] = [];
    for (const [id, b] of boxes) {
      const at = toWorld(frame, b.x, b.y, b.w, b.h);
      patch(doc, "artboards", id, { ...at, width: b.w, height: b.h, scaleX: 1, scaleY: 1 });
      moved.push(id);
    }
    const bg = layout === "background-cover" ? moved[0] : undefined;
    if (bg) {
      const firstOther = frameChildIds(doc, frameId).find((c) => c !== bg);
      const key = firstOther ? (get<Json>(doc, "artboards", firstOther)!.orderIndex as string) : null;
      try {
        if (key) patch(doc, "artboards", bg, { orderIndex: generateKeyBetween(null, key) });
      } catch {
        /* a malformed key from an old peer: leave the order */
      }
      if (get<Json>(doc, "artboards", bg)!.type === "layer") patch(doc, "artboards", bg, { fit: "cover" });
    }
    if (moved.length) touch(doc);
    return moved;
  });
}

// ---------- palette ----------

const rgb = (hex: string) => {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? [...h].map((c) => c + c).join("") : h.slice(0, 6);
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255) as [number, number, number];
};
/** WCAG relative luminance of a hex colour. */
export function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** WCAG contrast ratio of two hex colours (1..21). */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

export interface PaletteRoles {
  background: string;
  text: string;
  accents: string[];
}

/**
 * Roles from a palette, in its order of importance: the first colour is the background; text is the colour with the
 * best contrast on it (off-white or near-black when no palette colour reaches 4.5:1); the rest are accents.
 */
export function paletteRoles(swatches: string[]): PaletteRoles {
  const list = [...new Set(swatches.map((s) => s.toLowerCase()))];
  if (!list.length) throw new Error("a palette needs at least one colour");
  const background = list[0]!;
  const ranked = list.slice(1).sort((a, b) => contrast(b, background) - contrast(a, background));
  const best = ranked[0];
  const text = best && contrast(best, background) >= 4.5 ? best : contrast("#fdfdfd", background) >= contrast("#0e0e0e", background) ? "#fdfdfd" : "#0e0e0e";
  const accents = list.slice(1).filter((c) => c !== text);
  return { background, text, accents: accents.length ? accents : [text] };
}

export interface ApplyPaletteResult extends PaletteRoles {
  changed: string[];
  added: string[];
}

/**
 * Recolour a frame from a palette (one transaction): frame background, every text colour, shape fills (accents in
 * turn) and shape strokes (text colour). Locked layers keep their colours. With `addSwatches`, one swatch per colour
 * goes in a row along the bottom-left of the frame. Idempotent per frame (review 1z W10): a colour that already has a
 * swatch in the frame gets no second one, so applying the same palette twice (a re-mounted panel, a second tab, the
 * agent and the person) leaves the same document.
 */
export function applyPalette(doc: Y.Doc, frameId: string, swatches: string[], opts: { addSwatches?: boolean }, origin: OpOrigin): ApplyPaletteResult {
  const frame = getFrame(doc, frameId);
  if (!frame) throw new Error(`frame ${frameId} not found`);
  if (frame.locked) throw new Error(`frame ${frameId} is locked`);
  const roles = paletteRoles(swatches);
  const swatchHexes = [...new Set(swatches.map((s) => s.toLowerCase()))].slice(0, 12);
  // Validate everything before the first write: a yjs transaction does not roll back on a throw.
  for (const hex of [...swatchHexes, roles.background, roles.text, ...roles.accents]) HexSchema.parse(hex);
  const kids = frameChildren(doc, frameId);
  const existing = kids.filter((n): n is Extract<typeof n, { type: "swatch" }> => n.type === "swatch");
  const have = new Set(existing.map((n) => n.hex.toLowerCase()));
  const newHexes = opts.addSwatches ? swatchHexes.filter((hex) => !have.has(hex)) : [];
  if (kids.length + newHexes.length > FRAME_CHILDREN_MAX) {
    throw new Error(`frame ${frameId} has no room for ${newHexes.length} swatches (${FRAME_CHILDREN_MAX} nodes at most)`);
  }
  return tx(doc, origin, () => {
    const changed: string[] = [];
    const added: string[] = [];
    patch(doc, "artboards", frameId, { background: roles.background });
    changed.push(frameId);
    let k = 0;
    for (const n of kids) {
      if (n.locked) continue;
      if (n.type === "text") patch(doc, "artboards", n.id, { color: roles.text });
      else if (n.type === "shape") {
        const fill = n.shape === "line" ? null : roles.accents[k++ % roles.accents.length]!;
        patch(doc, "artboards", n.id, { fill, ...(n.stroke ? { stroke: roles.text } : {}), ...(n.shape === "line" ? { stroke: roles.text } : {}) });
      } else continue;
      changed.push(n.id);
    }
    if (newHexes.length) {
      const size = Math.max(24, Math.min(120, Math.round(Math.min(frame.width, frame.height) / 10)));
      const pad = Math.round(size / 2);
      // New swatches continue the row after the frame's existing ones.
      newHexes.forEach((hex, j) => {
        const i = existing.length + j;
        const role = hex === roles.background ? "background" : hex === roles.text ? "text" : "accent";
        added.push(addSwatch(doc, { frameId, hex, swatchRole: role, label: hex, x: pad + i * (size + pad / 2), y: frame.height - pad - size, width: size, height: size, name: `Swatch ${hex}` }, origin));
      });
    }
    touch(doc);
    return { ...roles, changed, added };
  });
}

// ---------- library items as frame layers (shared by the canvas tray drop and the agent's add_layer) ----------

/** The minimal item shape these helpers read; a StashItem fits it. Pure, so the agent and the web share one rule. */
export interface LayerSourceItem {
  id: string;
  kind: ItemKind;
  title?: string;
  cover?: { media: MediaRef; width: number | null; height: number | null } | null;
  assets?: { kind: string; media: MediaRef; poster: MediaRef | null; width: number | null; height: number | null }[];
  payload?: unknown;
}

export interface LayerSource {
  media: MediaRef;
  mediaKind: "image" | "video";
  part: string | null;
  /** Natural size when known. */
  width: number | null;
  height: number | null;
}

const LAYER_PART_RE = /^([A-Za-z]+)(?:\[(\d+)\])?$/;
const isRef = (v: unknown): v is MediaRef => !!v && typeof v === "object" && typeof (v as { root?: unknown }).root === "string";
const num = (v: unknown) => (typeof v === "number" && v > 0 ? v : null);

/**
 * The media a frame layer draws for an item (or part), by the same rule as remix sources: `assets[n]` is that asset
 * (a video stays a video; other kinds use their poster), `cover` is the cover; with no part an image or gif draws its
 * file, a video its video, anything else its cover. Remote media is refused (frames export headless from local files).
 * Returns a reason string when the item has nothing drawable.
 */
export function layerSourceFor(item: LayerSourceItem, part: string | null = null): LayerSource | string {
  const payload = (item.payload ?? {}) as Record<string, unknown>;
  let out: LayerSource | null = null;
  if (part) {
    const m = LAYER_PART_RE.exec(part);
    if (!m) return `part ${part} is not assets[n] or cover`;
    if (m[1] === "assets" && m[2] !== undefined) {
      const a = item.assets?.[Number(m[2])];
      if (!a) return `${item.id} has no ${part}`;
      if (a.kind === "image" || a.kind === "gif") out = { media: a.media, mediaKind: "image", part, width: a.width, height: a.height };
      else if (a.kind === "video") out = { media: a.media, mediaKind: "video", part, width: a.width, height: a.height };
      else if (a.poster) out = { media: a.poster, mediaKind: "image", part, width: a.width, height: a.height };
    } else if (m[1] === "cover" && item.cover) out = { media: item.cover.media, mediaKind: "image", part, width: item.cover.width, height: item.cover.height };
    else if (m[1] !== "cover") return `part ${part} is not assets[n] or cover`;
  } else if ((item.kind === "image" || item.kind === "gif" || item.kind === "video") && isRef(payload.media)) {
    out = { media: payload.media, mediaKind: item.kind === "video" ? "video" : "image", part: null, width: num(payload.width), height: num(payload.height) };
  } else if (item.cover) out = { media: item.cover.media, mediaKind: "image", part: null, width: item.cover.width, height: item.cover.height };
  if (!out) return `${item.id}${part ? ` ${part}` : ""} has no image or video to draw`;
  if (out.media.root === "remote") return `${item.id} is remote media; a frame draws only library or store files`;
  return out;
}

/** What a layer asserts about its source: the item it names and the media it draws. */
export interface LayerBinding {
  itemId: string;
  itemKind?: ItemKind;
  part: string | null;
  media: MediaRef;
  mediaKind: "image" | "video";
}

/**
 * Every media a layer for (item, part) may draw, each with the kind it draws as. No part: the item's own file
 * (`payload.media`, a video's poster) or its cover. `cover`: the cover. `assets[n]`: that asset's file (a video stays
 * a video) or its poster. Remote refs never count: a frame draws local files only. Pure: the web, the agent and the
 * sync server share it.
 */
export function layerMediaOptions(item: LayerSourceItem, part: string | null): { media: MediaRef; mediaKind: "image" | "video" }[] | string {
  const payload = (item.payload ?? {}) as Record<string, unknown>;
  const out: { media: MediaRef; mediaKind: "image" | "video" }[] = [];
  const add = (media: unknown, mediaKind: "image" | "video") => {
    if (isRef(media) && media.root !== "remote") out.push({ media, mediaKind });
  };
  if (part === null) {
    add(payload.media, item.kind === "video" ? "video" : "image");
    add(payload.poster, "image");
    add(item.cover?.media, "image");
  } else {
    const m = LAYER_PART_RE.exec(part);
    if (!m) return `part ${part} is not assets[n] or cover`;
    if (m[1] === "cover" && m[2] === undefined) add(item.cover?.media, "image");
    else if (m[1] === "assets" && m[2] !== undefined) {
      const a = item.assets?.[Number(m[2])];
      if (a) {
        add(a.media, a.kind === "video" ? "video" : "image");
        add(a.poster, "image");
      }
    } else return `part ${part} is not assets[n] or cover`;
  }
  return out;
}

const sameRef = (a: MediaRef, b: MediaRef) => "path" in a && "path" in b && a.root === b.root && a.path === b.path;

/**
 * Why a layer is not bound to the item it names, or null when it is (audit 2026-12-09 #77): the item must exist, the
 * layer's kind must be the item's kind, and its media must be one the item (or the named part) offers, drawn as the
 * kind that media is. A node cannot claim item A while showing media B or a path outside the item.
 */
export function layerBindingProblem(layer: LayerBinding, item: LayerSourceItem | null): string | null {
  if (!item) return `layer item ${layer.itemId} was not found`;
  if (item.id !== layer.itemId) return `layer names ${layer.itemId} but the item is ${item.id}`;
  if (layer.itemKind !== undefined && layer.itemKind !== item.kind) return `layer says ${layer.itemId} is a ${layer.itemKind}, the item is a ${item.kind}`;
  const options = layerMediaOptions(item, layer.part);
  if (typeof options === "string") return options;
  if (!options.some((o) => o.mediaKind === layer.mediaKind && sameRef(o.media, layer.media))) {
    return `layer media is not the media of item ${layer.itemId}${layer.part ? ` ${layer.part}` : ""}`;
  }
  return null;
}

/** A box for a layer of natural size (w, h) placed in a frame: at most `share` of the frame on each side, centred. */
export function fitLayerBox(frame: Pick<FrameNode, "width" | "height">, w: number | null, h: number | null, share = 0.6) {
  const nw = w ?? 1000,
    nh = h ?? 1000;
  const k = Math.min(1, (frame.width * share) / nw, (frame.height * share) / nh);
  const width = Math.max(1, Math.round(nw * k)),
    height = Math.max(1, Math.round(nh * k));
  return { x: Math.round((frame.width - width) / 2), y: Math.round((frame.height - height) / 2), width, height };
}

/** Hex colours an item carries: a palette's swatches, or a design kit's or brand guideline's palette. Max 12. */
export function paletteOf(item: LayerSourceItem): string[] {
  const p = (item.payload ?? {}) as { swatches?: unknown; palette?: unknown };
  const list = Array.isArray(p.swatches) ? p.swatches : Array.isArray(p.palette) ? p.palette : [];
  const hexes = list.map((s) => (s && typeof s === "object" ? (s as { hex?: unknown }).hex : null)).filter((h): h is string => typeof h === "string" && /^#[0-9a-fA-F]{6}$/.test(h));
  return [...new Set(hexes.map((h) => h.toLowerCase()))].slice(0, 12);
}

/** A font-family item's family name when it has a real font file, else null (specimen-only families cannot render). */
export function fontOf(item: LayerSourceItem): { fontItemId: string; fontFamily: string } | null {
  if (item.kind !== "font-family") return null;
  const p = (item.payload ?? {}) as { family?: unknown; files?: unknown };
  if (!Array.isArray(p.files) || !p.files.length) return null;
  const family = typeof p.family === "string" && p.family.trim() ? p.family.trim().slice(0, 120) : (item.title ?? "Font").slice(0, 120);
  return { fontItemId: item.id, fontFamily: family };
}

// ---------- wave 3: multi-frame makes, shots, links, motion (integrator, W3-0) ----------
// Each op checks everything first and writes after (a yjs transaction does not roll back on a throw), refuses locked
// nodes and checks the make type. Clearing a key deletes it (patch with undefined), so the stored node never holds null.

function unlockedFrame(doc: Y.Doc, frameId: string, types?: readonly MakeType[]): FrameNode {
  const frame = getFrame(doc, frameId);
  if (!frame) throw new Error(`frame ${frameId} not found`);
  if (frame.locked) throw new Error(`frame ${frameId} is locked`);
  if (types && !types.includes(frame.makeType)) throw new Error(`frame ${frameId} is a ${frame.makeType} frame, not ${types.join(" or ")}`);
  return frame;
}

function unlockedChild(doc: Y.Doc, nodeId: string): { node: NativeNode; frame: FrameNode } {
  const node = get<Json>(doc, "artboards", nodeId);
  if (!node || !isNativeNodeType(node.type)) throw new Error(`node ${nodeId} is not a frame layer`);
  if (node.locked) throw new Error(`layer ${nodeId} is locked`);
  const frame = node.parentId ? getFrame(doc, node.parentId) : null;
  if (!frame) throw new Error(`layer ${nodeId} has no frame`);
  return { node: node as NativeNode, frame };
}

/** Every frame of a make, by page then id. */
export function makeFrames(doc: Y.Doc, makeId: string): FrameNode[] {
  return listFrames(doc)
    .filter((f) => f.makeId === makeId)
    .sort((a, b) => a.page - b.page || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Add a frame to a multi-frame make (a further brand-kit page, storyboard shot or app screen) at `page`. The frame
 * must be unlinked or already in this make, and of the same make type as the make's other frames.
 */
export function joinMake(doc: Y.Doc, frameId: string, makeId: string, page: number, origin: OpOrigin): void {
  const frame = unlockedFrame(doc, frameId, MULTI_FRAME_MAKE_TYPES);
  if (frame.makeId && frame.makeId !== makeId) throw new Error(`frame ${frameId} belongs to another make`);
  const other = makeFrames(doc, makeId).find((f) => f.id !== frameId);
  if (other && other.makeType !== frame.makeType) throw new Error(`make ${makeId} holds ${other.makeType} frames, not ${frame.makeType}`);
  FrameNodeSchema.parse({ ...frame, makeId, page });
  tx(doc, origin, () => {
    patch(doc, "artboards", frameId, { makeId, page });
    touch(doc);
  });
}

/** Patch a storyboard frame's shot keys; a key set to undefined is cleared. */
export function setShot(doc: Y.Doc, frameId: string, shot: ShotPatch, origin: OpOrigin): void {
  const frame = unlockedFrame(doc, frameId, ["storyboard"]);
  const fields = ShotPatchSchema.parse(shot);
  FrameNodeSchema.parse({ ...frame, ...fields });
  tx(doc, origin, () => {
    patch(doc, "artboards", frameId, fields);
    touch(doc);
  });
}

/** Keys a call may have written on a frame and `restoreFrameMake` may put back (undefined = the key was unset). */
export type FrameMakeFields = Partial<Pick<FrameNode, "makeId" | "page"> & ShotPatch>;
const RESTORABLE = ["makeId", "page", "shotCaption", "shotType", "shotCamera", "shotDurationS", "shotTransition"] as const;

/**
 * Undo a failed call's writes on a frame it did not create (W1-A: an agent made a selected frame shot 1, then a later
 * step failed). Only the keys in `wrote`, and each only while the frame still holds what the call wrote: a key another
 * client changed since keeps that value. A key whose value in `prev` is undefined is deleted. It only undoes the call's
 * own writes, so it does not refuse a frame locked meanwhile. Returns the keys it kept; a frame that is gone: none.
 */
export function restoreFrameMake(doc: Y.Doc, frameId: string, wrote: FrameMakeFields, prev: FrameMakeFields, origin: OpOrigin): string[] {
  const frame = getFrame(doc, frameId);
  if (!frame) return [];
  const back: Record<string, unknown> = {};
  const kept: string[] = [];
  for (const k of RESTORABLE) {
    if (!(k in wrote)) continue;
    if (frame[k] === wrote[k]) back[k] = prev[k];
    else kept.push(k);
  }
  if (Object.keys(back).length) {
    FrameNodeSchema.parse({ ...frame, ...back });
    tx(doc, origin, () => {
      patch(doc, "artboards", frameId, back);
      touch(doc);
    });
  }
  return kept;
}

/**
 * Reorder a multi-frame make: `frameIds` is every frame of one make, in the new order; each gets page = its index.
 * One transaction, so one undo step.
 */
export function setPages(doc: Y.Doc, frameIds: string[], origin: OpOrigin): void {
  if (!frameIds.length) throw new Error("setPages: no frames");
  if (new Set(frameIds).size !== frameIds.length) throw new Error("setPages: a frame is listed twice");
  const frames = frameIds.map((id) => unlockedFrame(doc, id, MULTI_FRAME_MAKE_TYPES));
  const makeId = frames[0]!.makeId;
  if (!makeId || frames.some((f) => f.makeId !== makeId)) throw new Error("setPages: every frame must belong to one make");
  if (makeFrames(doc, makeId).length !== frames.length) throw new Error("setPages: list every frame of the make");
  tx(doc, origin, () => {
    frameIds.forEach((id, page) => patch(doc, "artboards", id, { page }));
    touch(doc);
  });
}

/** Link a layer on an app screen to another screen of the same make (a prototype hotspot); null removes the link. */
export function setLink(doc: Y.Doc, nodeId: string, toFrameId: string | null, origin: OpOrigin): void {
  const { frame } = unlockedChild(doc, nodeId);
  if (frame.makeType !== "app-screen") throw new Error(`layer ${nodeId} is not on an app screen`);
  if (toFrameId !== null) {
    const to = getFrame(doc, toFrameId);
    if (!to || to.makeType !== "app-screen") throw new Error(`frame ${toFrameId} is not an app screen`);
    if (!frame.makeId || to.makeId !== frame.makeId) throw new Error(`frame ${toFrameId} is not a screen of this make`);
  }
  tx(doc, origin, () => {
    patch(doc, "artboards", nodeId, { linkTo: toFrameId ?? undefined });
    touch(doc);
  });
}

/** Set a motion-frame layer's animation steps; null or [] removes them. */
export function setAnim(doc: Y.Doc, nodeId: string, steps: NodeAnim | null, origin: OpOrigin): void {
  const { frame } = unlockedChild(doc, nodeId);
  if (frame.makeType !== "motion") throw new Error(`layer ${nodeId} is not on a motion frame`);
  const anim = steps?.length ? NodeAnimSchema.parse(steps) : undefined;
  tx(doc, origin, () => {
    patch(doc, "artboards", nodeId, { anim });
    touch(doc);
  });
}

/** Set a motion frame's length (seconds) and frame rate; a key left out stays. */
export function setTiming(doc: Y.Doc, frameId: string, timing: { durationS?: number; fps?: number }, origin: OpOrigin): void {
  unlockedFrame(doc, frameId, ["motion"]);
  const fields: { durationS?: number; fps?: 24 | 30 } = {};
  if (timing.durationS !== undefined) fields.durationS = MotionDurationSchema.parse(timing.durationS);
  if (timing.fps !== undefined) fields.fps = MotionFpsSchema.parse(timing.fps);
  if (!Object.keys(fields).length) return;
  tx(doc, origin, () => {
    patch(doc, "artboards", frameId, fields);
    touch(doc);
  });
}
