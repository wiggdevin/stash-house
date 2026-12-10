/**
 * Frame membership at the end of a move (N4, owner note "frame drop behaviour"; fix 1 after the review of 21390cd).
 * The rule is the tray drop rule: the pointer at release decides. Over a frame, a top-level image, video, GIF or motion
 * card becomes that frame's layer and is clipped by it; off any frame it floats. A layer released outside its own frame
 * goes into the frame under the pointer, or, on the open canvas, becomes a top-level card.
 *
 * The node keeps its id: membership changes in place (@stash/doc membership.ts). The whole move is planned and checked
 * first; when any node cannot change (a palette card, a text layer, a layer with motion steps, an item not loaded, a
 * full frame, ...), nothing is written and the result says why: the host then reverts the whole gesture, so every
 * moved node goes back where it started.
 * A move that carries a frame or a pinned panel never changes membership (a frame carries its own layers).
 */
import { applyMembership, getFrame, ITEM_LOADING, orderMembership, planCardToLayer, planLayerAcross, planLayerToCard, LOCAL, type CardDraw, type LayerSourceItem, type MembershipStep } from "@stash/doc";
import { isNativeNodeType, type FrameNode, type StashItem } from "@stash/schema";
import type * as Y from "yjs";

type Pt = { x: number; y: number };
type Node = { id: string; type: string; parentId: string | null; name?: string; itemId?: string };

const nodeOf = (doc: Y.Doc, id: string) => doc.getMap<Y.Map<unknown>>("artboards").get(id)?.toJSON() as Node | undefined;
const inside = (f: Pick<FrameNode, "left" | "top" | "width" | "height">, p: Pt) => Math.abs(p.x - f.left) <= f.width / 2 && Math.abs(p.y - f.top) <= f.height / 2;

export interface SettleResult {
  /** The membership changes made (empty when none or refused); the host records them on the undo step. */
  steps: MembershipStep[];
  /** True when the move was refused: nothing was written, and the host puts every moved node back. */
  refused: boolean;
  /** Why the move was refused; null when it went as asked. */
  problem: string | null;
}

/** The nodes of a move that may change frame: null when the move is empty or carries a frame, a panel or anything else. */
export function membershipNodes(doc: Y.Doc, ids: readonly string[]): Node[] | null {
  if (!ids.length) return null;
  const out: Node[] = [];
  for (const id of ids) {
    const n = nodeOf(doc, id);
    if (!n || !(n.type === "item" || isNativeNodeType(n.type))) return null;
    out.push(n);
  }
  return out;
}

/**
 * The frame a move would put something into if released at `at` over `targetId`, for the "Drop as layer" mark; else
 * null. Only for a move the release would take (review WARN 6): it is planned as the release plans it, with the items
 * known so far (`itemOf`); an item not loaded yet does not hide the mark (the release reads it first).
 */
export function moveTargetFor(doc: Y.Doc, ids: readonly string[], at: Pt, targetId: string | null, itemOf: (itemId: string) => StashItem | null | undefined = () => undefined): string | null {
  if (!targetId) return null;
  const p = planFrameMove(doc, ids, at, targetId, itemOf, DRAW_UNKNOWN, true);
  return p && !p.problems.length && p.joins ? targetId : null;
}

/**
 * The library items a release at `at` over `targetId` would bind or unbind: the items of the cards that would become
 * layers and of the layers that would become cards. The host reads these from the server before it settles (BLOCK 3).
 * Empty when the move is refused whatever the items say (a palette card, a text layer, a full frame): it settles, and
 * is refused, at once.
 */
export function membershipItemIds(doc: Y.Doc, ids: readonly string[], at: Pt, targetId: string | null): string[] {
  const list = membershipNodes(doc, ids);
  const p = planFrameMove(doc, ids, at, targetId, () => undefined, DRAW_UNKNOWN, true);
  if (!list || !p || p.problems.length) return [];
  const out = new Set<string>();
  for (const n of list) {
    if (!n.itemId) continue;
    if (n.type === "item" ? !!targetId : n.type === "layer" && leaves(doc, n, at) && !(targetId && targetId !== n.parentId)) out.add(n.itemId);
  }
  return [...out];
}

/** The layers of a move that are outside their own frame at `at` (drawn unclipped while dragged; W6). */
export function layersOutside(doc: Y.Doc, ids: readonly string[], at: Pt): string[] {
  const list = membershipNodes(doc, ids);
  if (!list) return [];
  return list.filter((n) => {
    if (n.type === "item") return false;
    const own = n.parentId ? getFrame(doc, n.parentId) : null;
    return !!own && !own.locked && !inside(own, at);
  }).map((n) => n.id);
}

/**
 * Settle the frame membership of the nodes a move just carried (`ids`), released at the world point `at` over the
 * frame `targetId` (the frame `frameAt` finds there; null off any frame). `itemOf` gives a node's library item
 * (undefined while it is not loaded, null when it is gone) and `drawOf` a card's draw cache for it. One transaction
 * with origin LOCAL: inside the move's gesture it joins the move's undo step.
 */
export function settleFrameMove(
  doc: Y.Doc,
  ids: readonly string[],
  at: Pt,
  targetId: string | null,
  itemOf: (itemId: string) => StashItem | null | undefined,
  drawOf: (item: StashItem) => CardDraw,
): SettleResult {
  const p = planFrameMove(doc, ids, at, targetId, itemOf, drawOf);
  if (!p) return { steps: [], refused: false, problem: null };
  // All or nothing: one node that cannot change refuses the whole move.
  if (p.problems.length) return { steps: [], refused: true, problem: `Move: ${p.problems.join("; ")}` };
  const plan = orderMembership(doc, p.steps);
  if (typeof plan === "string") return { steps: [], refused: true, problem: `Move: ${plan}` };
  applyMembership(doc, plan, LOCAL);
  return { steps: p.steps, refused: false, problem: null };
}

/** A layer outside its own (unlocked) frame at `at`: it leaves that frame on release. */
const leaves = (doc: Y.Doc, n: Node, at: Pt) => {
  const own = n.parentId ? getFrame(doc, n.parentId) : null;
  return !!own && !own.locked && !inside(own, at);
};
/** Stands in for a card's draw while only planning (the mark): the draw is not written. */
const DRAW_UNKNOWN: (item: StashItem) => CardDraw = () => ({ title: "", cover: null, width: 1, height: 1 });

/**
 * Every membership step of the release, and every node's reason it cannot change; null when the move cannot change
 * membership at all. `loose`: an item not loaded yet is no reason (the mark; the release reads it first).
 */
function planFrameMove(
  doc: Y.Doc,
  ids: readonly string[],
  at: Pt,
  targetId: string | null,
  itemOf: (itemId: string) => StashItem | null | undefined,
  drawOf: (item: StashItem) => CardDraw,
  loose = false,
): { steps: MembershipStep[]; problems: string[]; joins: number } | null {
  const list = membershipNodes(doc, ids);
  if (!list) return null;
  const steps: MembershipStep[] = [];
  const problems: string[] = [];
  // Layers this move adds to each frame so far, for the frame's node limit.
  const added = new Map<string, number>();
  let joins = 0;
  const take = (r: MembershipStep | string, name: string, frameId: string | null) => {
    if (typeof r === "string" && !(loose && r === ITEM_LOADING)) return void problems.push(`${name}: ${r}`);
    if (typeof r !== "string") steps.push(r);
    if (frameId) {
      added.set(frameId, (added.get(frameId) ?? 0) + 1);
      if (frameId === targetId) joins++;
    }
  };
  for (const n of list) {
    const name = n.name || "item";
    if (n.type === "item") {
      if (targetId) take(planCardToLayer(doc, n.id, targetId, itemOf(n.itemId ?? "") as LayerSourceItem | null | undefined, added.get(targetId) ?? 0), name, targetId);
      continue;
    }
    if (!leaves(doc, n, at)) continue;
    if (targetId && targetId !== n.parentId) take(planLayerAcross(doc, n.id, targetId, added.get(targetId) ?? 0), name, targetId);
    else {
      const item = n.type === "layer" ? itemOf(n.itemId ?? "") : undefined;
      take(planLayerToCard(doc, n.id, item as LayerSourceItem | null | undefined, item ? drawOf(item) : null), name, null);
    }
  }
  return { steps, problems, joins };
}
