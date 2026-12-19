import { FRAME_CHILDREN_MAX, type NativeNode, type NodePlan } from "@stash/schema";
import type * as Y from "yjs";
import { slotNodeId } from "./ids.ts";
import { addLayer, addShape, addSwatch, addText, frameChildren, getFrame, setStyle } from "./maker-ops.ts";
import { frameChildIds, get, remove, type OpOrigin } from "./ops.ts";

export type SlotPlanResult = { added: number; kept: number; removed: number; ids: string[] };
const ALT_MAX = 64;
export const slotNodes = (doc: Y.Doc, frameId: string, prefix: string): NativeNode[] =>
  frameChildren(doc, frameId).filter((n) => n.name.startsWith(prefix));
export function slotPlanIds(doc: Y.Doc, frameId: string, plan: readonly NodePlan[], free: ReadonlySet<string> = new Set()): string[] {
  const seen = new Map<string, number>();
  return plan.map((n) => {
    const k = seen.get(n.slot) ?? 0;
    seen.set(n.slot, k + 1);
    for (let g = 0; g <= ALT_MAX; g++) {
      const id = slotNodeId(frameId, g ? `${n.slot}#${g}` : n.slot, k);
      if (free.has(id) || !get(doc, "artboards", id)) return id;
    }
    throw new Error(`no free layer id for slot ${n.slot}`);
  });
}
export function applySlotPlan(doc: Y.Doc, frameId: string, prefix: string, background: string, plan: readonly NodePlan[], origin: OpOrigin): SlotPlanResult {
  const frame = getFrame(doc, frameId);
  if (!frame) throw new Error("The frame is gone.");
  if (frame.locked) throw new Error("The frame is locked. Unlock it first.");
  const own = slotNodes(doc, frameId, prefix);
  const keep = new Set(own.filter((n) => n.locked).map((n) => n.name));
  const total = frameChildIds(doc, frameId).length - own.filter((n) => !n.locked).length + plan.filter((n) => !keep.has(n.slot)).length;
  if (total > FRAME_CHILDREN_MAX) throw new Error(`The frame would hold ${total} layers; the most is ${FRAME_CHILDREN_MAX}.`);
  const result: SlotPlanResult = { added: 0, kept: 0, removed: 0, ids: [] };
  doc.transact(() => {
    const cur = slotNodes(doc, frameId, prefix);
    const locked = new Set(cur.filter((n) => n.locked).map((n) => n.name));
    const stale = cur.filter((n) => !n.locked).map((n) => n.id);
    const ids = slotPlanIds(doc, frameId, plan, new Set(stale));
    if (stale.length) remove(doc, stale, origin);
    result.removed = stale.length;
    setStyle(doc, [frameId], { background }, origin);
    for (const [i, n] of plan.entries()) {
      if (locked.has(n.slot)) { result.kept += 1; continue; }
      const box = { frameId, x: n.x, y: n.y, width: n.width, height: n.height, name: n.slot, id: ids[i]! };
      if (n.type === "text") addText(doc, { ...box, text: n.text, style: n.style }, origin);
      else if (n.type === "swatch") addSwatch(doc, { ...box, hex: n.hex, label: n.label, swatchRole: n.swatchRole }, origin);
      else if (n.type === "shape") addShape(doc, { ...box, shape: n.shape, style: n.style }, origin);
      else {
        const a = n.asset;
        addLayer(doc, { ...box, itemId: a.itemId, itemKind: a.itemKind, part: a.part, media: a.media, mediaKind: a.mediaKind, fit: n.fit, role: n.pickRole }, origin);
        if (n.radius > 0) setStyle(doc, [box.id], { radius: n.radius }, origin);
      }
      result.added += 1;
      result.ids.push(box.id);
    }
  }, origin);
  return result;
}
