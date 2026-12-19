import { addLayer, layerBindingProblem, layerSourceFor, LOCAL, type ItemNode, type LayerSourceItem } from "@stash/doc";
import { FRAME_PRESETS, LayerNodeSchema, WORLD_LIMIT, type StashItem } from "@stash/schema";
import type * as Y from "yjs";
import { newFrame } from "./insert";

export const motionPresetFor = (width: number, height: number): "motion-wide" | "motion-vertical" | "motion-square" => {
  const r = width > 0 && height > 0 ? width / height : 1;
  return r >= 4 / 3 ? "motion-wide" : r <= 3 / 4 ? "motion-vertical" : "motion-square";
};

export const motionBlock = (n: Pick<ItemNode, "itemKind" | "locked" | "genStatus"> | undefined): string | null =>
  !n ? "select one image or video card" : n.genStatus ? "wait for the generation to finish" : n.itemKind !== "image" && n.itemKind !== "video" ? "only image and video cards" : n.locked ? "locked: unlock it first" : null;

function nearSpot(card: ItemNode, cw: number, ch: number, w: number, h: number): { x: number; y: number } | null {
  const a = ((card.angle || 0) * Math.PI) / 180, bw = Math.abs(cw * Math.cos(a)) + Math.abs(ch * Math.sin(a)), bh = Math.abs(cw * Math.sin(a)) + Math.abs(ch * Math.cos(a));
  const l = card.left - bw / 2, r = card.left + bw / 2, t = card.top - bh / 2, b = card.top + bh / 2;
  return [{ x: r + 80 + w / 2, y: t + h / 2 }, { x: l - 80 - w / 2, y: t + h / 2 }, { x: l + w / 2, y: b + 80 + h / 2 }]
    .find((p) => Math.abs(p.x) + w / 2 <= WORLD_LIMIT && Math.abs(p.y) + h / 2 <= WORLD_LIMIT) ?? null;
}

export function cardToMotion(doc: Y.Doc, card: ItemNode, item: StashItem): { frameId: string; layerId: string } {
  if (item.id !== card.itemId) throw new Error("the card's item has changed");
  if (item.kind !== "image" && item.kind !== "video") throw new Error("only image and video items");
  if (item.kind !== card.itemKind) throw new Error(`the item is now a ${item.kind}, the card says ${card.itemKind}`);
  const src = layerSourceFor(item as unknown as LayerSourceItem, card.part ?? null);
  if (typeof src === "string") throw new Error(src);
  const layer = { itemId: item.id, itemKind: item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind, fit: "cover" as const, role: null };
  const binding = layerBindingProblem(layer, item as unknown as LayerSourceItem);
  if (binding) throw new Error(binding);
  const fields = LayerNodeSchema.pick({ itemId: true, itemKind: true, part: true, media: true, mediaKind: true, fit: true, role: true }).safeParse(layer);
  if (!fields.success) throw new Error(`the layer would be invalid: ${fields.error.issues[0]?.path.join(".")} ${fields.error.issues[0]?.message}`);
  const cw = card.width * (card.scaleX || 1), ch = card.height * (card.scaleY || 1);
  const presetId = src.width && src.height && src.width > 0 && src.height > 0 ? motionPresetFor(src.width, src.height) : motionPresetFor(cw, ch);
  const preset = FRAME_PRESETS.find((p) => p.id === presetId)!, near = nearSpot(card, cw, ch, preset.width, preset.height);
  if (!near) throw new Error("no room for the frame inside the canvas limit");
  let out = { frameId: "", layerId: "" };
  doc.transact(() => {
    const frameId = newFrame(doc, "motion", presetId, near, LOCAL);
    out = { frameId, layerId: addLayer(doc, { frameId, ...layer, item: item as unknown as LayerSourceItem, x: 0, y: 0, width: preset.width, height: preset.height, name: (item.title || item.id).slice(0, 200) }, LOCAL) };
  }, LOCAL);
  return out;
}
