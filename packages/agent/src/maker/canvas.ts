import { addLayer, addShape, addText, applyPalette, bindingKey, createFrame, findFreeCentre, fitLayerBox, fontOf, frameChildIds, frameChildren, get, getFrame, isSitePageView, layerEditProblem, layerSourceFor, layoutFrame, obstacles, paletteOf, PLACEMENT_GAP, reorderInFrame, replaceLayerItem, setStyle, setText, type LayerSourceItem } from "@stash/doc";
import { ADD_ELEMENTS_MAX, ADD_ELEMENTS_TEXT_MAX, FRAME_CHILDREN_MAX, FRAME_PRESETS, MAKER_RUN_CAPS, STORYBOARD_FILL, addElementsTextChars, addElementsTextMessage, framePreset, mediaUrl, textStrokeAdjustment, type CanvasItemNode, type FrameNode, type MediaRef, type NativeNode, type StylePatch } from "@stash/schema";
import * as Y from "yjs";
import type { Doc } from "yjs";
import { recordedEdit } from "../edit-record";
import { ToolError } from "../errors";
import { assertInFence } from "../fence";
import { bandOf } from "../placement";
import { isOutsideAgent, runWithCanvasCap } from "../room";
import { untrusted } from "../untrusted";
import type { ToolContext, ToolHandlers } from "../tools";
import { allowNonGrow, apiFetch, assertEditableIds, currentCanvas, editRefusal, flushed, MAX_VIEW_CALLS, needCanvas, origin } from "./http";

type Names = "create_frame" | "add_text" | "add_layer" | "add_shape" | "add_elements" | "reorder_layers" | "set_style" | "set_text" | "replace_image" | "apply_palette" | "layout_frame";
const r = Math.round, CLIP = 200;
const clipText = (s: string) => (s.length > CLIP ? `${s.slice(0, CLIP)}…` : s);
const bindingOf = (m: { toJSON(): Record<string, unknown> } | undefined) => (m ? bindingKey(m.toJSON()) : null);
const padOf = (f: Pick<FrameNode, "width" | "height">) => r(Math.min(f.width, f.height) * 0.06);

function takeNodes(ctx: ToolContext, n: number, unit?: string): (unused: number) => void {
  const used = (ctx.budget.maker ??= {}), next = (used.nodes ?? 0) + n;
  if (next > MAKER_RUN_CAPS.nodes) {
    const left = MAKER_RUN_CAPS.nodes - (used.nodes ?? 0);
    throw new ToolError(left > 0 ? `this run has ${left} of its ${MAKER_RUN_CAPS.nodes} nodes left; ${unit ? `send at most ${left} ${unit}` : `this call needs ${n}`}` : `this run has used its nodes limit (${MAKER_RUN_CAPS.nodes})`);
  }
  used.nodes = next;
  return (unused) => { used.nodes = Math.max(0, (used.nodes ?? 0) - unused); };
}
async function withNodeBudget<T>(ctx: ToolContext, n: number, fn: () => Promise<T>, unit?: string): Promise<T> {
  const refund = takeNodes(ctx, n, unit);
  try { return await fn(); } catch (e) { refund(n); throw e; }
}
function editableFrame(ctx: ToolContext, doc: Doc, frameId: string): FrameNode {
  const frame = getFrame(doc, frameId);
  if (!frame) throw new ToolError(`frame ${frameId} not found; create_frame returns frame ids, and the user's selection lists theirs`);
  const why = editRefusal(ctx, doc, frameId);
  if (why) throw new ToolError(`${why}. Work in frames you created or the user selected.`);
  return frame;
}
function assertOutsideParentFrames(ctx: ToolContext, doc: Doc, nodeIds: readonly string[]): void {
  const parentIds = new Set<string>(), artboards = doc.getMap("artboards");
  for (const id of nodeIds) { const pid = (artboards.get(id) as { get(k: string): unknown } | undefined)?.get("parentId"); if (typeof pid === "string" && getFrame(doc, pid)) parentIds.add(pid); }
  assertEditableIds(ctx, doc, [...parentIds], "Work in frames you created or the user selected.");
}
function assertLayerEditable(ctx: ToolContext, doc: Doc, id: string, want: "text" | "layer" | "order"): void {
  const grantFrameIds = ctx.config.mode === "google" ? [] : (ctx.config.grantFrameIds ?? []);
  const why = editRefusal(ctx, doc, id, { grantFrameIds }) ?? layerEditProblem(doc, id, want);
  if (why) throw new ToolError(`${why}. Change only layers you made or the user selected.`);
  if (isOutsideAgent(ctx)) assertOutsideParentFrames(ctx, doc, [id]);
}
export function cardDrawOf(ctx: ToolContext, item: { title?: unknown; cover?: { media?: MediaRef; width?: number | null; height?: number | null } | null; colors?: string[] }): CanvasItemNode["cache"] {
  const cover = item.cover?.media ? mediaUrl(item.cover.media, ctx.workspaceId ? { workspaceId: ctx.workspaceId } : undefined, ctx.config.mode) : null;
  return { title: item.title as string, cover, width: item.cover?.width ?? 400, height: item.cover?.height ?? 500, ...(item.colors?.length ? { colors: item.colors.slice(0, 5) } : {}) };
}
function whyOf(e: unknown): string {
  if (e instanceof ToolError) return e.message;
  const issues = (e as { issues?: { path: unknown[]; message: string }[] }).issues;
  return Array.isArray(issues) ? issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : e instanceof Error ? e.message.slice(0, 300) : "the canvas refused the change";
}
const op = <T>(fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof ToolError) throw e; throw new ToolError(whyOf(e)); } };
/** Said after a refused item: what makes it usable, so the call is not sent again unchanged. */
function lookUpFirst(ctx: ToolContext): string {
  const has = (tool: string) => !ctx.config.tools || ctx.config.tools.has(tool);
  const by = (ctx.budget.callsLeft ?? Infinity) < 2 ? [] : [has("search_library") && "search_library", has("view_items") && (ctx.budget.views ?? 0) < MAX_VIEW_CALLS && "view_items"].filter(Boolean);
  const ask = "ask the person to select the item and send another message, or go on without it and say so";
  return by.length ? `Look it up with ${by.join(" or ")}, then send this again; the same call without that is refused again. If that does not work, ${ask}` : `The same call is refused again: ${ask}`;
}
/** The add_layer call that shows a card's item in a frame, or nothing when that call is known to be refused. */
export function layerInstead(ctx: ToolContext, doc: Doc, frameId: string, card: { get(k: string): unknown }): string {
  const frame = getFrame(doc, frameId), itemId = card.get("itemId"), part = card.get("part") ?? null, status = card.get("genStatus");
  if ((ctx.config.tools && !ctx.config.tools.has("add_layer")) || (ctx.budget.callsLeft ?? 1) < 1 || (ctx.budget.maker?.nodes ?? 0) >= MAKER_RUN_CAPS.nodes) return "";
  if (!frame || isSitePageView(frame) || frameChildIds(doc, frameId).length >= FRAME_CHILDREN_MAX) return "";
  if (typeof itemId !== "string" || (status && status !== "success") || (part !== null && !(typeof part === "string" && /^(?:assets\[\d+\]|cover)$/.test(part)))) return "";
  return `. If the item has a picture or video stored in Stash House, add_layer with frameId ${frameId} and itemId ${itemId}${part ? `, part ${part}` : ""} shows it there`;
}
async function fetchItem(ctx: ToolContext, itemId: string): Promise<LayerSourceItem> {
  const res = await apiFetch(ctx, `/items/${encodeURIComponent(itemId)}?use=make`);
  if (res.status === 404) throw new ToolError(`item ${itemId} not found`, { failure: { code: "item_not_found", status: 404 } });
  if (res.status === 403) {
    const body = (await res.json().catch(() => null)) as { error?: unknown; code?: unknown } | null, why = body?.error;
    const code = typeof why === "string" && /mock placeholder/i.test(why) ? "placeholder_item" : typeof body?.code === "string" ? body.code : undefined;
    const said = typeof why === "string" && why ? why.slice(0, 300) : `item ${itemId} is not in the items this run may use`;
    throw new ToolError(code === "source_not_found" ? `${said}. ${lookUpFirst(ctx)}` : said, { failure: { code, status: 403 } });
  }
  if (!res.ok) throw new ToolError(`could not read item ${itemId} (HTTP ${res.status})`, { failure: { status: res.status } });
  const body = (await res.json().catch(() => null)) as { item?: LayerSourceItem } | null;
  if (!body?.item || typeof body.item.id !== "string" || typeof body.item.kind !== "string") throw new ToolError(`item ${itemId} came back malformed`);
  return body.item;
}
async function fontFamilyOf(ctx: ToolContext, fontItemId: string | null | undefined): Promise<string | null> {
  if (typeof fontItemId !== "string") return null;
  if (!fontItemId) throw new ToolError("fontItemId must be a font item id, or null to clear the font");
  const font = fontOf(await fetchItem(ctx, fontItemId));
  if (!font) throw new ToolError(`item ${fontItemId} is not a font family with a font file`);
  return font.fontFamily;
}
function contentBottom(doc: Doc, frame: FrameNode): number | null {
  const ids = frameChildIds(doc, frame.id);
  if (!ids.length) return null;
  const top0 = frame.top - frame.height / 2;
  return Math.max(...ids.map((id) => { const n = doc.getMap("artboards").get(id) as { get(k: string): number }; return n.get("top") + n.get("height") / 2 - top0; }));
}
export function textHeight(text: string, width: number, fontSize: number, lineHeight: number): number {
  const perLine = Math.max(1, Math.floor(width / (fontSize * 0.55)));
  return Math.max(1, Math.ceil(text.split("\n").reduce((a, p) => a + Math.max(1, Math.ceil(p.length / perLine)), 0) * fontSize * lineHeight));
}
function textGeometry(doc: Doc, frame: FrameNode, text: string, style: StylePatch, input: { x?: number; y?: number; width?: number }) {
  const pad = padOf(frame), fontSize = style.fontSize ?? 48, lineHeight = style.lineHeight ?? 1.2;
  const x = r(input.x ?? pad), width = r(input.width ?? Math.max(fontSize, frame.width - x - pad)), height = textHeight(text, width, fontSize, lineHeight), bottom = contentBottom(doc, frame);
  return { x, y: r(input.y ?? (bottom === null ? pad : Math.min(bottom + r(pad / 2), Math.max(pad, frame.height - pad - height)))), width, height };
}

export const handlers: Pick<ToolHandlers, Names> = {
  async create_frame(ctx, input) {
    const { doc } = needCanvas(ctx), preset = input.presetId && input.presetId !== "custom" ? framePreset(input.presetId) : undefined;
    if (preset && preset.makeType !== input.makeType) throw new ToolError(`preset ${preset.id} is for ${preset.makeType} frames, not ${input.makeType}`);
    const fallback = FRAME_PRESETS.find((p) => p.makeType === input.makeType)!;
    if (!preset && (input.width === undefined) !== (input.height === undefined)) throw new ToolError("give both width and height, or a presetId");
    const width = r(input.width ?? preset?.width ?? fallback.width), height = r(input.height ?? preset?.height ?? fallback.height);
    const presetId = input.width !== undefined || input.height !== undefined ? (preset && preset.width === width && preset.height === height ? preset.id : "custom") : (preset ?? fallback).id;
    return flushed(ctx, await withNodeBudget(ctx, 1, async () => {
      let at: { x: number; y: number }, moved = false;
      if (input.x !== undefined && input.y !== undefined) {
        // kept exactly unless the frame would cover a node or a frame's title, or have its own covered; sections may hold it
        const near = { x: r(input.x), y: r(input.y) };
        const holds = obstacles(doc).filter((b) => doc.getMap("sections").has(b.id)
          && near.x - width / 2 >= b.left && near.x + width / 2 <= b.left + b.width && near.y - height / 2 >= b.top && near.y + height / 2 <= b.top + b.height);
        const spot = { near, width, height, exclude: holds.map((b) => b.id), labels: "frame" as const };
        at = findFreeCentre(doc, { ...spot, gap: 0 });
        moved = at.x !== near.x || at.y !== near.y;
        if (moved) at = findFreeCentre(doc, { ...spot, gap: PLACEMENT_GAP * 4 });
      } else {
        const band = bandOf(ctx.config.context.visible), obs = obstacles(doc);
        const near = band ? { x: band.x + band.width / 2, y: band.y + band.height / 2 }
          : obs.length ? { x: (Math.min(...obs.map((b) => b.left)) + Math.max(...obs.map((b) => b.left + b.width))) / 2, y: (Math.min(...obs.map((b) => b.top)) + Math.max(...obs.map((b) => b.top + b.height))) / 2 } : { x: 0, y: 0 };
        at = findFreeCentre(doc, { near: { x: input.x ?? near.x, y: input.y ?? near.y }, width, height, gap: PLACEMENT_GAP * 4, labels: "frame" });
      }
      const { value: id, note: undo } = await recordedEdit(ctx, doc, () => "Added a frame", () => op(() => runWithCanvasCap(ctx, doc, (t) => createFrame(t, { makeType: input.makeType, presetId, width, height, name: input.name, background: input.background ?? (input.makeType === "storyboard" ? STORYBOARD_FILL : undefined), x: r(at.x), y: r(at.y) }, origin(ctx)))));
      return { ...undo, frameId: id, makeType: input.makeType, presetId, width, height, x: r(at.x), y: r(at.y), note: `${moved ? `Moved from the x/y asked for (${input.x}, ${input.y}): it would have covered something or a frame title. ` : ""}x/y is the frame centre in world units; layer x/y are frame-local px from its top-left.` };
    }), doc);
  },
  // A call that waits (on the web API, say) before it writes takes the copy current then and checks its targets there:
  // another call's refused write can make the peer reload its copy meanwhile (peer.ts), and a write to the dropped copy
  // never reaches the canvas.
  async add_text(ctx, input) {
    let doc = needCanvas(ctx).doc;
    editableFrame(ctx, doc, input.frameId);
    const out = await withNodeBudget(ctx, 1, async () => {
      let style: StylePatch = { ...input.style, ...textStrokeAdjustment({}, input.style ?? {}) };
      const family = await fontFamilyOf(ctx, style.fontItemId);
      if (family && !style.fontFamily) style = { ...style, fontFamily: family };
      doc = await currentCanvas(ctx);
      const frame = editableFrame(ctx, doc, input.frameId), box = textGeometry(doc, frame, input.text, style, input);
      const { value: nodeId, note } = await recordedEdit(ctx, doc, () => "Added a text layer", () => op(() => runWithCanvasCap(ctx, doc, (t) => addText(t, { frameId: frame.id, text: input.text, ...box, style }, origin(ctx)))));
      return { nodeId, frameId: frame.id, ...box, ...note };
    });
    return flushed(ctx, out, doc);
  },
  async add_layer(ctx, input) {
    let doc = needCanvas(ctx).doc;
    editableFrame(ctx, doc, input.frameId);
    const out = await withNodeBudget(ctx, 1, async () => {
      const item = await fetchItem(ctx, input.itemId), src = layerSourceFor(item, input.part ?? null);
      if (typeof src === "string") throw new ToolError(src);
      doc = await currentCanvas(ctx);
      const frame = editableFrame(ctx, doc, input.frameId), cover = input.role === "background" && input.width === undefined && input.height === undefined;
      const box = cover ? { x: 0, y: 0, width: frame.width, height: frame.height } : fitLayerBox(frame, input.width ?? src.width, input.height ?? src.height);
      if (input.width !== undefined) box.width = r(input.width);
      if (input.height !== undefined) box.height = r(input.height);
      if (input.x !== undefined) box.x = r(input.x);
      if (input.y !== undefined) box.y = r(input.y);
      const { value: id, note } = await recordedEdit(ctx, doc, () => "Added an image layer", () => op(() => runWithCanvasCap(ctx, doc, (t) => addLayer(t, { frameId: frame.id, itemId: item.id, itemKind: item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind, item, fit: input.fit ?? "cover", role: input.role ?? null, ...box, name: (item.title ?? item.id).slice(0, 200) }, origin(ctx)))));
      return untrusted({ nodeId: id, frameId: frame.id, itemId: item.id, title: (item.title ?? "").slice(0, 200), part: src.part, mediaKind: src.mediaKind, ...box, ...note });
    });
    return flushed(ctx, out, doc);
  },
  async add_shape(ctx, input) {
    const { doc } = needCanvas(ctx), frame = editableFrame(ctx, doc, input.frameId);
    return flushed(ctx, await withNodeBudget(ctx, 1, async () => {
      const box = { x: r(input.x), y: r(input.y), width: r(input.width), height: r(input.height) };
      const { value: nodeId, note } = await recordedEdit(ctx, doc, () => "Added a shape", () => op(() => runWithCanvasCap(ctx, doc, (t) => addShape(t, { frameId: frame.id, shape: input.shape, ...box, style: input.style }, origin(ctx)))));
      return { nodeId, frameId: frame.id, shape: input.shape, ...box, ...note };
    }), doc);
  },
  async add_elements(ctx, input) {
    let doc = needCanvas(ctx).doc;
    const n = input.elements.length;
    editableFrame(ctx, doc, input.frameId);
    if (n < 1 || n > ADD_ELEMENTS_MAX) throw new ToolError(`add_elements takes 1 to ${ADD_ELEMENTS_MAX} elements, got ${n}; split the batch into smaller calls`);
    const chars = addElementsTextChars(input.elements);
    if (chars > ADD_ELEMENTS_TEXT_MAX) throw new ToolError(addElementsTextMessage(chars));
    const out = await withNodeBudget(ctx, n, async () => {
      const fonts = new Map<string, string | { problem: string }>();
      let unread: unknown; // a font read that failed: the log says why, not that the batch was malformed
      for (const el of input.elements) {
        const id = el.type === "text" ? el.style?.fontItemId : null;
        if (typeof id !== "string" || fonts.has(id)) continue;
        try { fonts.set(id, (await fontFamilyOf(ctx, id))!); } catch (e) { unread ??= e; fonts.set(id, { problem: whyOf(e) }); }
      }
      doc = await currentCanvas(ctx);
      const frame = editableFrame(ctx, doc, input.frameId), o = origin(ctx);
      type Plan = { problem: string } | ((target: Doc) => { nodeId: string; type: "shape" | "text"; x: number; y: number; width: number; height: number });
      const plans: Plan[] = input.elements.map((el) => {
        if (el.type === "shape") { const box = { x: r(el.x), y: r(el.y), width: r(el.width), height: r(el.height) }; return (t) => ({ nodeId: addShape(t, { frameId: frame.id, shape: el.shape, ...box, style: el.style }, o), type: "shape", ...box }); }
        let style: StylePatch = { ...el.style, ...textStrokeAdjustment({}, el.style ?? {}) };
        const font = typeof style.fontItemId === "string" ? fonts.get(style.fontItemId) : undefined;
        if (typeof font === "object") return font;
        if (font && !style.fontFamily) style = { ...style, fontFamily: font };
        return (t) => { const box = textGeometry(t, frame, el.text, style, el); return { nodeId: addText(t, { frameId: frame.id, text: el.text, ...box, style }, o), type: "text", ...box }; };
      });
      const problems: string[] = [], scratch = new Y.Doc();
      try {
        Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
        plans.forEach((plan, i) => {
          const label = `element ${i} (${input.elements[i]!.type})`;
          if (typeof plan !== "function") return void problems.push(`${label}: ${plan.problem}`);
          try { plan(scratch); } catch (e) { problems.push(`${label}: ${whyOf(e)}`); }
        });
      } finally { scratch.destroy(); }
      if (problems.length) throw new ToolError(`nothing was added: ${problems.length} of ${n} elements are invalid. ${problems.slice(0, 5).join("; ")}${problems.length > 5 ? `; and ${problems.length - 5} more` : ""}. Fix them and send the whole batch again.`, { cause: unread });
      const { value: nodes, note } = await recordedEdit(ctx, doc, (n) => `Added ${n} layer${n === 1 ? "" : "s"}`, () => op(() => runWithCanvasCap(ctx, doc, (t) => t.transact(() => plans.map((plan) => (plan as Exclude<Plan, { problem: string }>)(t)), o))));
      return { frameId: frame.id, added: nodes.length, nodes, ...note };
    }, "elements");
    return flushed(ctx, out, doc);
  },
  async reorder_layers(ctx, { nodeId, where, siblingId }) {
    const { doc } = needCanvas(ctx);
    assertLayerEditable(ctx, doc, nodeId, "order");
    op(() => runWithCanvasCap(ctx, doc, (t) => reorderInFrame(t, nodeId, where === "above" || where === "below" ? { side: where, siblingId: siblingId! } : where, origin(ctx))));
    return flushed(ctx, { nodeId, where, siblingId }, doc);
  },
  async set_style(ctx, input) {
    needCanvas(ctx);
    const family = await fontFamilyOf(ctx, input.style.fontItemId), doc = await currentCanvas(ctx);
    const style: StylePatch = family && !input.style.fontFamily ? { ...input.style, fontFamily: family } : input.style;
    assertInFence(ctx, doc, input.nodeIds);
    assertEditableIds(ctx, doc, input.nodeIds, "Style only nodes you made or the user selected.", { grantFrameIds: ctx.config.mode === "google" ? [] : (ctx.config.grantFrameIds ?? []) });
    if (isOutsideAgent(ctx)) assertOutsideParentFrames(ctx, doc, input.nodeIds);
    const o = origin(ctx);
    const { value: changed, note } = await recordedEdit(ctx, doc, (n) => `Restyled ${n} node${n === 1 ? "" : "s"}`, () => op(() => runWithCanvasCap(ctx, doc, (t) => t.transact(() => {
      const ids = setStyle(t, input.nodeIds, style, o);
      for (const id of ids) { const node = get<NativeNode>(t, "artboards", id), extra = node?.type === "text" ? textStrokeAdjustment(node, style) : null; if (extra) setStyle(t, [id], extra, o); }
      return ids;
    }, o), allowNonGrow)));
    return flushed(ctx, { changed, keys: Object.keys(style), ...note }, doc);
  },
  async set_text(ctx, input) {
    const { doc } = needCanvas(ctx);
    assertInFence(ctx, doc, [input.nodeId]);
    assertLayerEditable(ctx, doc, input.nodeId, "text");
    const before = String((doc.getMap("artboards").get(input.nodeId) as { get(k: string): unknown }).get("text") ?? ""), shrinking = Buffer.byteLength(input.text) < Buffer.byteLength(before);
    const { note } = await recordedEdit(ctx, doc, () => "Changed text", () => op(() => runWithCanvasCap(ctx, doc, (t) => setText(t, input.nodeId, input.text, origin(ctx)), { allowOverCap: ({ beforeBytes, afterBytes }) => afterBytes <= beforeBytes || (shrinking && afterBytes <= beforeBytes + 64) })));
    return flushed(ctx, untrusted({ nodeId: input.nodeId, changed: "text", before: clipText(before), after: clipText(input.text), ...note }), doc);
  },
  async replace_image(ctx, input) {
    const first = needCanvas(ctx).doc;
    assertLayerEditable(ctx, first, input.nodeId, "layer");
    const target = first.getMap("artboards").get(input.nodeId) as { toJSON(): Record<string, unknown> } | undefined, was = bindingOf(target);
    const item = await fetchItem(ctx, input.itemId), doc = await currentCanvas(ctx);
    assertLayerEditable(ctx, doc, input.nodeId, "layer");
    const now = doc.getMap("artboards").get(input.nodeId) as typeof target;
    // on a reloaded copy the layer is a new object: it is the same layer when it shows the same picture
    if (!now || (doc === first && now !== target) || bindingOf(now) !== was) throw new ToolError(`layer ${input.nodeId} changed while item ${input.itemId} was read; look at it again before you replace its picture`);
    const card = { cache: cardDrawOf(ctx, item as never), parts: (item as { canvas?: { parts?: string[] } }).canvas?.parts ?? [] };
    const out = op(() => runWithCanvasCap(ctx, doc, (d) => replaceLayerItem(d, input.nodeId, { item, part: input.part ?? null, card }, origin(ctx)), allowNonGrow));
    return flushed(ctx, untrusted({ nodeId: out.nodeId, changed: "image", before: out.before, after: { ...out.after, title: (item.title ?? "").slice(0, CLIP) } }), doc);
  },
  async apply_palette(ctx, input) {
    let doc = needCanvas(ctx).doc;
    const checkTargets = (frameId: string) => { if (isOutsideAgent(ctx)) assertEditableIds(ctx, doc, frameChildren(doc, frameId).filter((n) => !n.locked && (n.type === "text" || n.type === "shape")).map((n) => n.id), "Recolour only nodes you made or the user selected."); };
    editableFrame(ctx, doc, input.frameId); checkTargets(input.frameId);
    if (!input.swatches?.length && !input.paletteItemId) throw new ToolError("give swatches (hex colours) or a paletteItemId");
    const refund = takeNodes(ctx, input.addSwatches ? 12 : 0);
    let swatches = input.swatches ?? [], title: string | null = null, frame: FrameNode, res: ReturnType<typeof applyPalette>;
    try {
      if (!swatches.length && input.paletteItemId) {
        const item = await fetchItem(ctx, input.paletteItemId);
        swatches = paletteOf(item); title = (item.title ?? "").slice(0, 200);
        if (!swatches.length) throw new ToolError(`item ${input.paletteItemId} has no colours`);
        doc = await currentCanvas(ctx);
      }
      frame = editableFrame(ctx, doc, input.frameId); checkTargets(frame.id);
      res = op(() => runWithCanvasCap(ctx, doc, (t) => applyPalette(t, frame.id, swatches, { addSwatches: input.addSwatches }, origin(ctx)), { allowOverCap: ({ result, beforeBytes, afterBytes }) => result.added.length === 0 || afterBytes <= beforeBytes }));
    } catch (e) { refund(input.addSwatches ? 12 : 0); throw e; }
    refund(input.addSwatches ? 12 - res.added.length : 0);
    const out = { frameId: frame.id, background: res.background, text: res.text, accents: res.accents, changed: res.changed, addedSwatches: res.added };
    return flushed(ctx, title === null ? out : untrusted({ ...out, palette: title }), doc);
  },
  async layout_frame(ctx, input) {
    const { doc } = needCanvas(ctx), frame = editableFrame(ctx, doc, input.frameId);
    if (input.nodeIds) {
      const kids = new Set(frameChildIds(doc, frame.id)), stray = input.nodeIds.filter((id) => !kids.has(id));
      if (stray.length) throw new ToolError(`not layers of frame ${frame.id}: ${stray.slice(0, 5).join(", ")}`);
    }
    if (isOutsideAgent(ctx)) {
      const wanted = input.nodeIds ? new Set(input.nodeIds) : null, active = frameChildren(doc, frame.id).filter((n) => !n.locked && n.visible !== false && (!wanted || wanted.has(n.id)));
      const movedIds = input.layout === "background-cover"
        ? (() => { const o = [...active.filter((n) => n.type === "layer" && n.role === "background"), ...active.filter((n) => n.type === "layer"), ...active], p = o.find((n) => n.type === "layer") ?? o[0]; return p ? [p.id] : []; })()
        : active.map((n) => n.id);
      assertEditableIds(ctx, doc, input.nodeIds ? [...input.nodeIds, ...movedIds] : movedIds, "Arrange only nodes you made or the user selected.");
    }
    const moved = op(() => layoutFrame(doc, frame.id, input.layout, { gap: input.gap, padding: input.padding, nodeIds: input.nodeIds }, origin(ctx)));
    const top0 = frame.top - frame.height / 2, left0 = frame.left - frame.width / 2;
    const boxes = moved.map((id) => { const n = doc.getMap("artboards").get(id) as { get(k: string): number }, w = n.get("width"), h = n.get("height"); return { nodeId: id, x: r(n.get("left") - w / 2 - left0), y: r(n.get("top") - h / 2 - top0), width: r(w), height: r(h) }; });
    return flushed(ctx, { frameId: frame.id, layout: input.layout, moved: boxes, note: moved.length ? undefined : "nothing to arrange: the frame has no unlocked, visible layers" }, doc);
  },
};

const shapeKeys = "Shape style keys: fill (hex or null), stroke, strokeWidth, radius, opacity. Text keys such as color, noFill or fontSize do not apply to a shape: colour it with fill.";
const textStroke = "For text, set stroke (hex or null to clear) and strokeWidth (0–200 px), with noFill: true for a hollow outline (minimum 1 px) that retains the original color. A color alone starts at 1 px. Clearing the stroke restores fill.";

export const descriptions: Record<Names, string> = {
  create_frame: "Create a frame (ad, brand-kit page, site, clip or board) from a preset (default: the make type's first preset) or a custom width and height. Without x/y it goes to a free spot near the content. An x/y that would cover another node or a frame title is moved to the nearest clear spot. Returns frameId, size and the x/y used.",
  add_text: "Add one text node to a frame you made or the user selected (frame-local px from its top-left); for many shapes and texts, use add_elements. Without x/y it goes below the existing layers inside the padding; height fits the text. Style keys: fontFamily, fontItemId (a library font-family item), fontSize, fontWeight, fontStyle, lineHeight, letterSpacing, color, align, textTransform, opacity. " + textStroke,
  add_layer: "Draw a library item inside a frame: an image or gif draws its file, a video its video, other kinds their cover; part 'assets[n]' or 'cover' picks a part. role 'background' without a size covers the frame. Local media only. Returns nodeId and box.",
  add_shape: "Add one rectangle, ellipse or line to a frame (frame-local px). " + shapeKeys + " For a screen, card, layout or mockup, use add_elements.",
  add_elements: `Draw a screen, card, layout or mockup: 1–${ADD_ELEMENTS_MAX} shapes and texts into one frame in one call (frame-local px), drawn in order, back to front. The texts together hold at most ${ADD_ELEMENTS_TEXT_MAX.toLocaleString("en-US")} characters; split a longer batch. Each element is {type:"shape", shape (rect, ellipse or line), x, y, width, height, style?} or {type:"text", text, x?, y?, width?, style?}, with add_shape's and add_text's rules and defaults (a text without y goes below the layers before it; height fits the text). ${shapeKeys} Text style keys are add_text's. All or nothing: if any element is invalid, nothing is added and the error names up to 5 bad elements by index. Returns nodeIds in input order with their boxes. Use add_shape or add_text only for a single addition.`,
  reorder_layers: "Move one editable layer (nodeId) within its frame. Use where front or back for the ends, or above or below with a siblingId for an adjacent position. get_canvas lists layers from back to front.",
  set_style: "Change style keys on frames or frame layers you made or the user selected, or layers of a selected frame with layersEditable in `inspiration.frames`. Each key must apply to the node type (frame: background; text: font keys and color; layer: fit, radius, opacity; shape: fill, stroke, strokeWidth, radius; swatch: hex). " + textStroke,
  set_text: "Replace the words of one text layer in place: one you made, the user selected, or a layer of a selected frame with layersEditable. Position, size, style and stacking stay. Not for a site (change_site) or a storyboard shot's caption (a shot field). Returns the old and the new text.",
  replace_image: "Give one image layer another picture in place: a library or user item (itemId, optional part 'assets[n]' or 'cover'), images only, under add_layer's source rules. Box, fit, style, name and stacking stay. Same edit scope as set_text; not for a site (change_site) or a storyboard shot's sb.still layer (the ShotStillPicker panel). Returns the old and the new item.",
  apply_palette: "Recolour a frame from hex swatches or a palette item (palette, design kit or brand guideline): the first colour becomes the background, the most readable one the text, the rest shape fills. addSwatches puts the colours in a row of swatch nodes.",
  layout_frame: "Arrange a frame's unlocked layers: stack-vertical or stack-horizontal (reading order), grid, center, or background-cover (the back-most image or video layer fills the frame and goes to the back). gap and padding default to 3% and 6% of the frame's short side.",
};
