import { LOCAL, applySlotPlan, frameChildIds, getFrame, slotNodes } from "@stash/doc";
import { FRAME_CHILDREN_MAX, type NodePlan } from "@stash/schema";
import type * as Y from "yjs";

export { slotNodes };

export function planProblem(doc: Y.Doc, frameId: string, prefix: string, plan: readonly NodePlan[]): string | null {
  const frame = getFrame(doc, frameId);
  if (!frame) return "the frame is gone";
  if (frame.locked) return "the frame is locked";
  const own = slotNodes(doc, frameId, prefix);
  const locked = new Set(own.filter((n) => n.locked).map((n) => n.name));
  const total = frameChildIds(doc, frameId).length - own.filter((n) => !n.locked).length + plan.filter((n) => !locked.has(n.slot)).length;
  return total > FRAME_CHILDREN_MAX ? `the frame would hold ${total} layers; the most is ${FRAME_CHILDREN_MAX}` : null;
}

export const keptNote = (kept: number) => (kept ? [`${kept} locked node${kept === 1 ? "" : "s"} kept as they are.`] : []);
export const missingNote = (n: number) => (n ? [`${n} pick${n === 1 ? " is" : "s are"} no longer in the library and were skipped.`] : []);

export const applyPlan = (doc: Y.Doc, frameId: string, prefix: string, background: string, plan: readonly NodePlan[]) =>
  applySlotPlan(doc, frameId, prefix, background, plan, LOCAL);
