/**
 * "Make motion" (N3): one image or video card becomes a motion frame beside it, the card's media filling the frame as
 * one cover layer. The card stays. One transaction (one undo step), origin local-user.
 */
import { addLayer, layerBindingProblem, layerSourceFor, LOCAL, type ItemNode, type LayerSourceItem } from "@stash/doc";
import { FRAME_PRESETS, LayerNodeSchema, WORLD_LIMIT, type StashItem } from "@stash/schema";
import type * as Y from "yjs";
import { newFrame } from "./insert";

/** Gap between the card and the new frame, as newFrame keeps between frames. */
const GAP = 80;

/** The motion preset nearest the ratio (wide 16:9, square, vertical 9:16; split at 4:3 and 3:4). */
export function motionPresetFor(width: number, height: number): "motion-wide" | "motion-vertical" | "motion-square" {
  const r = width > 0 && height > 0 ? width / height : 1;
  return r >= 4 / 3 ? "motion-wide" : r <= 3 / 4 ? "motion-vertical" : "motion-square";
}

/** Why a card cannot become motion, or null when it can. */
export function motionBlock(n: Pick<ItemNode, "itemKind" | "locked" | "genStatus"> | undefined): string | null {
  if (!n) return "select one image or video card";
  if (n.genStatus) return "wait for the generation to finish";
  if (n.itemKind !== "image" && n.itemKind !== "video") return "only image and video cards";
  if (n.locked) return "locked: unlock it first";
  return null;
}

/** Why this item cannot become the card's motion layer (it must be the card's own item, same media kind), or null. */
export function motionItemProblem(card: Pick<ItemNode, "itemId" | "itemKind">, item: Pick<StashItem, "id" | "kind">): string | null {
  if (item.id !== card.itemId) return "the card's item has changed";
  if (item.kind !== "image" && item.kind !== "video") return "only image and video items";
  if (item.kind !== card.itemKind) return `the item is now a ${item.kind}, the card says ${card.itemKind}`;
  return null;
}

/**
 * Where the frame goes: right of the card's drawn (rotated, scaled) box with the tops level, else left of it, else
 * below it, the first whose whole frame is inside the world limit. newFrame then moves it to the nearest free spot.
 */
function nearSpot(card: ItemNode, cw: number, ch: number, w: number, h: number): { x: number; y: number } | null {
  const a = ((card.angle || 0) * Math.PI) / 180;
  const bw = Math.abs(cw * Math.cos(a)) + Math.abs(ch * Math.sin(a)),
    bh = Math.abs(cw * Math.sin(a)) + Math.abs(ch * Math.cos(a));
  const l = card.left - bw / 2,
    r = card.left + bw / 2,
    t = card.top - bh / 2,
    b = card.top + bh / 2;
  const spots = [
    { x: r + GAP + w / 2, y: t + h / 2 },
    { x: l - GAP - w / 2, y: t + h / 2 },
    { x: l + w / 2, y: b + GAP + h / 2 },
  ];
  return spots.find((p) => Math.abs(p.x) + w / 2 <= WORLD_LIMIT && Math.abs(p.y) + h / 2 <= WORLD_LIMIT) ?? null;
}

/**
 * Adds the frame and its layer; returns both ids. Every check (item, media, layer fields, room) runs before the first
 * write, so a refusal throws with nothing written: a Yjs transaction does not roll back.
 */
export function cardToMotion(doc: Y.Doc, card: ItemNode, item: StashItem): { frameId: string; layerId: string } {
  const why = motionItemProblem(card, item);
  if (why) throw new Error(why);
  const src = layerSourceFor(item as unknown as LayerSourceItem, card.part ?? null);
  if (typeof src === "string") throw new Error(src);
  const layer = { itemId: item.id, itemKind: item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind, fit: "cover" as const, role: null };
  const binding = layerBindingProblem(layer, item as unknown as LayerSourceItem);
  if (binding) throw new Error(binding);
  const fields = LayerNodeSchema.pick({ itemId: true, itemKind: true, part: true, media: true, mediaKind: true, fit: true, role: true }).safeParse(layer);
  if (!fields.success) throw new Error(`the layer would be invalid: ${fields.error.issues[0]?.path.join(".")} ${fields.error.issues[0]?.message}`);
  const cw = card.width * (card.scaleX || 1),
    ch = card.height * (card.scaleY || 1);
  // The media's own size when both sides are known, else the card's: never one of each.
  const natural = !!src.width && !!src.height && src.width > 0 && src.height > 0;
  const presetId = natural ? motionPresetFor(src.width!, src.height!) : motionPresetFor(cw, ch);
  const preset = FRAME_PRESETS.find((p) => p.id === presetId)!;
  const near = nearSpot(card, cw, ch, preset.width, preset.height);
  if (!near) throw new Error("no room for the frame inside the canvas limit");
  let out = { frameId: "", layerId: "" };
  doc.transact(() => {
    const frameId = newFrame(doc, "motion", presetId, near, LOCAL);
    const layerId = addLayer(
      doc,
      { frameId, ...layer, item: item as unknown as LayerSourceItem, x: 0, y: 0, width: preset.width, height: preset.height, name: (item.title || item.id).slice(0, 200) },
      LOCAL,
    );
    out = { frameId, layerId };
  }, LOCAL);
  return out;
}
