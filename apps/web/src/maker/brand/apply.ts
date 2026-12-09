/**
 * Applies a maker engine's node plan to a frame for the person (origin LOCAL, so the canvas UndoManager tracks it).
 * Each node is named by its plan slot. A re-layout removes the unlocked nodes under the slot prefix and adds the new
 * plan in one transaction, so Build or Update is one undo step. A node the person locked keeps its slot: the plan's
 * node for that slot is skipped, and other nodes (the person's own, or a slot layer moved to another frame or renamed
 * out of the prefix) are never touched.
 *
 * The replace and the stable slot ids live in @stash/doc `applySlotPlan`, shared with the agent's compose_ad and
 * make_brand_kit, so the panel and the agent converge on one node per slot (review 2z B5, N2).
 */
import { LOCAL, applySlotPlan, frameChildIds, getFrame, slotNodes } from "@stash/doc";
import { FRAME_CHILDREN_MAX, type NodePlan } from "@stash/schema";
import type * as Y from "yjs";

export type ApplyResult = { added: number; kept: number; removed: number };
export { slotNodes };

/**
 * Why `applyPlan` would fail on this frame, or null: the frame is gone or locked, or the result would hold more than
 * FRAME_CHILDREN_MAX nodes. Lets a caller refuse before a multi-frame write starts (a Yjs transaction does not roll back).
 */
export function planProblem(doc: Y.Doc, frameId: string, prefix: string, plan: readonly NodePlan[]): string | null {
  const frame = getFrame(doc, frameId);
  if (!frame) return "the frame is gone";
  if (frame.locked) return "the frame is locked";
  const own = slotNodes(doc, frameId, prefix);
  const locked = new Set(own.filter((n) => n.locked).map((n) => n.name));
  const removed = own.filter((n) => !n.locked).length;
  const added = plan.filter((n) => !locked.has(n.slot)).length;
  const total = frameChildIds(doc, frameId).length - removed + added;
  return total > FRAME_CHILDREN_MAX ? `the frame would hold ${total} layers; the most is ${FRAME_CHILDREN_MAX}` : null;
}

export function applyPlan(doc: Y.Doc, frameId: string, prefix: string, background: string, plan: readonly NodePlan[]): ApplyResult {
  const { added, kept, removed } = applySlotPlan(doc, frameId, prefix, background, plan, LOCAL);
  return { added, kept, removed };
}
