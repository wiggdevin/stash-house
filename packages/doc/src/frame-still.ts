/**
 * A picture in a frame (W1-B1). Shared by the storyboard panel (ShotStillPicker) and the generation job on the server,
 * so a shot's still is written one way.
 *
 * Generation targets: a storyboard shot (replace `sb.still`), a bound ad or motion frame (contain on top) or an
 * ordinary frame with no make (cover at the back). A site frame or page view, a frame of any other make, a locked frame and
 * a shot whose still is locked are refused with a plain reason. `generationTarget` also returns the target's state, a
 * canonical snapshot of the frame and its whole still slot (`targetState`). A job compares that state at landing with
 * the state it was approved on, in the same synchronous call as the write, and lands nothing when they differ. Both are
 * pure functions over one Y.Doc.
 */
import { FRAME_CHILDREN_MAX, type FrameNode } from "@stash/schema";
import type * as Y from "yjs";
import { addLayer, frameChildren, getFrame, layerBindingProblem, layerSourceFor, makeFrames, reorderInFrame, type LayerSourceItem } from "./maker-ops.ts";
import { frameChildIds, isSitePageView, LOCAL, remove, type OpOrigin } from "./ops.ts";
import { slotNodes, slotPlanIds } from "./slot-plan.ts";

/** The still layer's slot name: make_storyboard's cover layer, the ShotStillPicker's layer and a generated still share it. */
export const STILL_SLOT = "sb.still";

export type StillResult = { ok: true; ids: string[] } | { ok: false; reason: string };
const no = (reason: string): StillResult => ({ ok: false, reason });

/**
 * A library item as the shot's still: the unlocked `sb.still` layer is replaced by a layer of the item that covers the
 * frame, sent to the back so captions and text stay on top. One transaction (one undo step). Same slot rule and stable
 * ids as `applyPlan` (`slotNodes`, `slotPlanIds`), without its frame-background write: a shot keeps its own background.
 * A locked still is kept and nothing is added.
 */
export function setShotStill(doc: Y.Doc, makeId: string, frameId: string, item: LayerSourceItem, part: string | null = null, origin: OpOrigin = LOCAL): StillResult {
  const frame = makeFrames(doc, makeId).find((f) => f.id === frameId);
  if (!frame) return no("That shot is no longer on the board.");
  if (frame.locked) return no("This shot is locked. Unlock it first.");
  const own = slotNodes(doc, frameId, STILL_SLOT);
  if (own.some((x) => x.locked)) return no("This shot's still is locked. Unlock it first.");
  const src = layerSourceFor(item, part);
  if (typeof src === "string") return no(`That item cannot be a still: ${src}.`);
  // Checked before the transaction: addLayer throwing after the remove would leave the shot without its still.
  const bound = layerBindingProblem({ itemId: item.id, itemKind: item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind }, item);
  if (bound) return no(`That item cannot be a still: ${bound}.`);
  const stale = own.map((x) => x.id);
  // addLayer throws on a full frame; a still that replaces another keeps the count.
  if (!stale.length && frameChildIds(doc, frameId).length >= FRAME_CHILDREN_MAX) return no(`This shot is full (${FRAME_CHILDREN_MAX} layers).`);
  const [id] = slotPlanIds(doc, frameId, [{ slot: STILL_SLOT }] as never, new Set(stale));
  doc.transact(() => {
    if (stale.length) remove(doc, stale, origin);
    addLayer(
      doc,
      { id, frameId, itemId: item.id, itemKind: item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind, fit: "cover", role: "background", x: 0, y: 0, width: frame.width, height: frame.height, name: STILL_SLOT },
      origin,
    );
    reorderInFrame(doc, id!, "back", origin);
  }, origin);
  return { ok: true, ids: [id!] };
}

export type GenerationTarget =
  | { ok: true; kind: "shot" | "frame"; frame: FrameNode; state: string; fit: "contain" | "cover" }
  | { ok: false; reason: string };

/**
 * Whether a generation may land in `frameId`, and the state it would land on. The one allow list of targets: a
 * storyboard shot, an ad or motion frame, or a frame with no make. Everything else is refused here and nowhere else.
 * `fit` is how the picture will sit: "contain" (whole, on top) in a bound ad or motion frame, else "cover".
 */
export function generationTarget(doc: Y.Doc, frameId: string): GenerationTarget {
  const f = getFrame(doc, frameId);
  if (!f) return { ok: false, reason: `frame ${frameId} is not on this canvas` };
  if (f.makeType === "site") {
    return {
      ok: false,
      reason: isSitePageView(f)
        ? `frame ${frameId} is a page view of a site; pictures for a site go through the site tools`
        : `frame ${frameId} is a site frame; pictures for a site go through the site tools`,
    };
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

/** JSON with object keys sorted at every level: the same content always gives the same string. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/**
 * The target as approved (fix batch 1, B-03): the frame's make, page, lock and size, and every field of every still
 * slot node (id, lock, item, part, media, kind, fit, position, size, crop or transform), slots sorted by id. Only the
 * stacking order is left out: a landing sends the still to the back again. A still replaced under its stable slot id,
 * or edited in place, gives another state.
 */
function targetState(f: FrameNode, slot: readonly object[]): string {
  const nodes = slot.map((n) => {
    const { orderIndex: _o, ...rest } = n as Record<string, unknown>;
    return rest;
  });
  nodes.sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
  return canonical({ frame: { makeType: f.makeType, makeId: f.makeId, page: f.page ?? null, locked: f.locked === true, width: f.width, height: f.height }, slot: nodes });
}

/**
 * Lands a saved item in its target frame when the target is still exactly as approved (`state` from
 * generationTarget). Check and write run in one synchronous call, so no other edit can come between them. A frame that
 * is gone is never made again; a changed frame gets nothing.
 */
export function landGeneration(doc: Y.Doc, input: { frameId: string; state: string; item: LayerSourceItem; name: string }, origin: OpOrigin): StillResult {
  const t = generationTarget(doc, input.frameId);
  if (!t.ok) return no(t.reason);
  if (t.state !== input.state) return no(`frame ${input.frameId}, its make or its still changed after the approval`);
  if (t.kind === "shot") return setShotStill(doc, t.frame.makeId!, t.frame.id, input.item, null, origin);
  const src = layerSourceFor(input.item, null);
  if (typeof src === "string") return no(`the result cannot be a layer: ${src}`);
  // Bound ad and motion frames keep every layer. A static, frame-sized contain box centres the whole image for the full timeline.
  const onTop = t.fit === "contain";
  // addLayer throws on a full frame; the job would report that as an unreachable sync server.
  if (frameChildIds(doc, t.frame.id).length >= FRAME_CHILDREN_MAX) return no(`frame ${t.frame.id} is full (${FRAME_CHILDREN_MAX} nodes)`);
  let id = "";
  doc.transact(() => {
    id = addLayer(
      doc,
      { frameId: t.frame.id, itemId: input.item.id, itemKind: input.item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind, fit: onTop ? "contain" : "cover", role: onTop ? null : "background", x: 0, y: 0, width: t.frame.width, height: t.frame.height, name: input.name, item: input.item },
      origin,
    );
    if (!onTop) reorderInFrame(doc, id, "back", origin);
  }, origin);
  return frameChildren(doc, t.frame.id).some((n) => n.id === id) ? { ok: true, ids: [id] } : no("the layer could not be added");
}
