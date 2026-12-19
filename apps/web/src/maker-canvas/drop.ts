import { addLayer, addSwatch, addText, fitLayerBox, fontOf, frameChildIds, getFrame, layerSourceFor, paletteOf, LOCAL, type LayerSourceItem } from "@stash/doc";
import { FRAME_CHILDREN_MAX, type FrameNode, type StashItem } from "@stash/schema";
import type * as Y from "yjs";
import { headlineSize } from "./insert";

interface LayerDropResult { ids: string[]; skipped: { itemId: string; title: string; reason: string }[] }
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function dropIntoFrame(doc: Y.Doc, frameId: string, items: readonly StashItem[], at: { x: number; y: number }): LayerDropResult {
  const frame = getFrame(doc, frameId);
  if (!frame) throw new Error("the frame is gone");
  const step = Math.round(Math.min(frame.width, frame.height) * 0.04);
  const lx = at.x - (frame.left - frame.width / 2), ly = at.y - (frame.top - frame.height / 2);
  const out: LayerDropResult = { ids: [], skipped: [] };
  doc.transact(() => {
    items.forEach((item, i) => {
      const off = i * step;
      const placeBox = (w: number, h: number) => ({
        x: Math.round(clamp(lx + off - w / 2, -w / 2, frame.width - w / 2)),
        y: Math.round(clamp(ly + off - h / 2, -h / 2, frame.height - h / 2)),
        width: w, height: h,
      });
      try { out.ids.push(...dropOne(doc, frame, item as unknown as LayerSourceItem, placeBox)); }
      catch (e) { out.skipped.push({ itemId: item.id, title: item.title, reason: e instanceof Error ? e.message : String(e) }); }
    });
  }, LOCAL);
  return out;
}

function dropOne(doc: Y.Doc, frame: FrameNode, item: LayerSourceItem, placeBox: (w: number, h: number) => { x: number; y: number; width: number; height: number }): string[] {
  const font = fontOf(item);
  if (font) {
    const size = headlineSize(frame);
    const text = (String((item.payload as { sampleText?: unknown })?.sampleText ?? "") || font.fontFamily).slice(0, 120);
    const w = Math.round(Math.min(frame.width * 0.8, Math.max(size * 4, text.length * size * 0.55)));
    const box = placeBox(w, Math.ceil(size * 1.2 * Math.max(1, Math.ceil((text.length * size * 0.55) / w))));
    return [addText(doc, { frameId: frame.id, text, ...box, name: font.fontFamily, style: { fontFamily: font.fontFamily, fontItemId: font.fontItemId, fontSize: size } }, LOCAL)];
  }
  if (item.kind === "font-family") throw new Error("this font family has no font file, only specimen images");
  const colours = item.kind === "palette" || item.kind === "design-kit" || item.kind === "brand-guideline" ? paletteOf(item) : [];
  if (colours.length) {
    if (frameChildIds(doc, frame.id).length + colours.length > FRAME_CHILDREN_MAX)
      throw new Error(`frame ${frame.id} has no room for ${colours.length} swatches (${FRAME_CHILDREN_MAX} nodes at most)`);
    const size = Math.max(24, Math.round(Math.min(frame.width, frame.height) / 10)), gap = Math.round(size / 4);
    const row = placeBox(colours.length * size + (colours.length - 1) * gap, size);
    return colours.map((hex, i) => addSwatch(doc, { frameId: frame.id, hex, label: hex, x: row.x + i * (size + gap), y: row.y, width: size, height: size, name: `Swatch ${hex}` }, LOCAL));
  }
  const src = layerSourceFor(item);
  if (typeof src === "string") throw new Error(src);
  const fit = fitLayerBox(frame, src.width, src.height);
  return [addLayer(doc, { frameId: frame.id, itemId: item.id, itemKind: item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind, item, ...placeBox(fit.width, fit.height), name: (item.title || item.id).slice(0, 200) }, LOCAL)];
}
