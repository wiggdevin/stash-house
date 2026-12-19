import { FRAME_CHILDREN_MAX, type FrameNode } from "@stash/schema";
import type * as Y from "yjs";
import { addLayer, frameChildren, getFrame, layerBindingProblem, layerSourceFor, makeFrames, reorderInFrame, type LayerSourceItem } from "./maker-ops.ts";
import { frameChildIds, isSitePageView, LOCAL, remove, type OpOrigin } from "./ops.ts";
import { slotNodes, slotPlanIds } from "./slot-plan.ts";

export const STILL_SLOT = "sb.still";
export type StillResult = { ok: true; ids: string[] } | { ok: false; reason: string };
export type GenerationTarget =
  | { ok: true; kind: "shot" | "frame"; frame: FrameNode; state: string; fit: "contain" | "cover" }
  | { ok: false; reason: string };
const no = (reason: string): StillResult => ({ ok: false, reason });
export function setShotStill(doc: Y.Doc, makeId: string, frameId: string, item: LayerSourceItem, part: string | null = null, origin: OpOrigin = LOCAL): StillResult {
  const frame = makeFrames(doc, makeId).find((f) => f.id === frameId);
  if (!frame) return no("That shot is no longer on the board.");
  if (frame.locked) return no("This shot is locked. Unlock it first.");
  const own = slotNodes(doc, frameId, STILL_SLOT);
  if (own.some((x) => x.locked)) return no("This shot's still is locked. Unlock it first.");
  const src = layerSourceFor(item, part);
  if (typeof src === "string") return no(`That item cannot be a still: ${src}.`);
  const bound = layerBindingProblem({ itemId: item.id, itemKind: item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind }, item);
  if (bound) return no(`That item cannot be a still: ${bound}.`);
  const stale = own.map((x) => x.id);
  if (!stale.length && frameChildIds(doc, frameId).length >= FRAME_CHILDREN_MAX) return no(`This shot is full (${FRAME_CHILDREN_MAX} layers).`);
  const [id] = slotPlanIds(doc, frameId, [{ slot: STILL_SLOT }] as never, new Set(stale));
  doc.transact(() => {
    if (stale.length) remove(doc, stale, origin);
    addLayer(doc, { id, frameId, itemId: item.id, itemKind: item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind, fit: "cover", role: "background", x: 0, y: 0, width: frame.width, height: frame.height, name: STILL_SLOT }, origin);
    reorderInFrame(doc, id!, "back", origin);
  }, origin);
  return { ok: true, ids: [id!] };
}
export function generationTarget(doc: Y.Doc, frameId: string): GenerationTarget {
  const f = getFrame(doc, frameId);
  if (!f) return { ok: false, reason: `frame ${frameId} is not on this canvas` };
  if (f.makeType === "site") {
    return { ok: false, reason: `frame ${frameId} is ${isSitePageView(f) ? "a page view of a site" : "a site frame"}; pictures for a site go through the site tools` };
  }
  const shot = f.makeType === "storyboard" && f.makeId !== null;
  if (!shot && f.makeId !== null && f.makeType !== "motion" && f.makeType !== "ad") {
    return { ok: false, reason: `frame ${frameId} belongs to a ${f.makeType} make; use a storyboard shot, an ad or motion frame, or a frame with no make` };
  }
  if (f.locked) return { ok: false, reason: `frame ${frameId} is locked` };
  const slot = shot ? slotNodes(doc, frameId, STILL_SLOT) : [];
  if (slot.some((n) => n.locked)) return { ok: false, reason: `the still of shot ${frameId} is locked` };
  return { ok: true, kind: shot ? "shot" : "frame", frame: f, state: targetState(f, slot), fit: !shot && f.makeId !== null ? "contain" : "cover" };
}
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}
function targetState(f: FrameNode, slot: readonly object[]): string {
  const nodes = slot.map((n) => { const { orderIndex: _o, ...rest } = n as Record<string, unknown>; return rest; });
  nodes.sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
  return canonical({ frame: { makeType: f.makeType, makeId: f.makeId, page: f.page ?? null, locked: f.locked === true, width: f.width, height: f.height }, slot: nodes });
}
export function landGeneration(doc: Y.Doc, input: { frameId: string; state: string; item: LayerSourceItem; name: string }, origin: OpOrigin): StillResult {
  const t = generationTarget(doc, input.frameId);
  if (!t.ok) return no(t.reason);
  if (t.state !== input.state) return no(`frame ${input.frameId}, its make or its still changed after the approval`);
  if (t.kind === "shot") return setShotStill(doc, t.frame.makeId!, t.frame.id, input.item, null, origin);
  const src = layerSourceFor(input.item, null);
  if (typeof src === "string") return no(`the result cannot be a layer: ${src}`);
  const onTop = t.fit === "contain";
  if (frameChildIds(doc, t.frame.id).length >= FRAME_CHILDREN_MAX) return no(`frame ${t.frame.id} is full (${FRAME_CHILDREN_MAX} nodes)`);
  let id = "";
  doc.transact(() => {
    id = addLayer(doc, {
      frameId: t.frame.id, itemId: input.item.id, itemKind: input.item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind,
      fit: onTop ? "contain" : "cover", role: onTop ? null : "background", x: 0, y: 0, width: t.frame.width, height: t.frame.height, name: input.name, item: input.item,
    }, origin);
    if (!onTop) reorderInFrame(doc, id, "back", origin);
  }, origin);
  return frameChildren(doc, t.frame.id).some((n) => n.id === id) ? { ok: true, ids: [id] } : no("the layer could not be added");
}
