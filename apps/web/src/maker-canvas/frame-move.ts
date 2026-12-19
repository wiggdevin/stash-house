import { applyMembership, getFrame, ITEM_LOADING, orderMembership, planCardToLayer, planLayerAcross, planLayerToCard, LOCAL, type CardDraw, type LayerSourceItem, type MembershipStep } from "@stash/doc";
import { isNativeNodeType, type FrameNode, type StashItem } from "@stash/schema";
import type * as Y from "yjs";

type Pt = { x: number; y: number };
type Node = { id: string; type: string; parentId: string | null; name?: string; itemId?: string };
interface SettleResult { steps: MembershipStep[]; refused: boolean; problem: string | null }

const nodeOf = (doc: Y.Doc, id: string) => doc.getMap<Y.Map<unknown>>("artboards").get(id)?.toJSON() as Node | undefined;
const inside = (f: Pick<FrameNode, "left" | "top" | "width" | "height">, p: Pt) => Math.abs(p.x - f.left) <= f.width / 2 && Math.abs(p.y - f.top) <= f.height / 2;
const leaves = (doc: Y.Doc, n: Node, at: Pt) => {
  const own = n.parentId ? getFrame(doc, n.parentId) : null;
  return !!own && !own.locked && !inside(own, at);
};
const DRAW_UNKNOWN: (item: StashItem) => CardDraw = () => ({ title: "", cover: null, width: 1, height: 1 });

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

export function moveTargetFor(doc: Y.Doc, ids: readonly string[], at: Pt, targetId: string | null, itemOf: (itemId: string) => StashItem | null | undefined = () => undefined): string | null {
  if (!targetId) return null;
  const p = planFrameMove(doc, ids, at, targetId, itemOf, DRAW_UNKNOWN, true);
  return p && !p.problems.length && p.joins ? targetId : null;
}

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

export function layersOutside(doc: Y.Doc, ids: readonly string[], at: Pt): string[] {
  const list = membershipNodes(doc, ids);
  return list ? list.filter((n) => n.type !== "item" && leaves(doc, n, at)).map((n) => n.id) : [];
}

export function settleFrameMove(
  doc: Y.Doc, ids: readonly string[], at: Pt, targetId: string | null,
  itemOf: (itemId: string) => StashItem | null | undefined, drawOf: (item: StashItem) => CardDraw,
): SettleResult {
  const p = planFrameMove(doc, ids, at, targetId, itemOf, drawOf);
  if (!p) return { steps: [], refused: false, problem: null };
  if (p.problems.length) return { steps: [], refused: true, problem: `Move: ${p.problems.join("; ")}` };
  const plan = orderMembership(doc, p.steps);
  if (typeof plan === "string") return { steps: [], refused: true, problem: `Move: ${plan}` };
  applyMembership(doc, plan, LOCAL);
  return { steps: p.steps, refused: false, problem: null };
}

function planFrameMove(
  doc: Y.Doc, ids: readonly string[], at: Pt, targetId: string | null,
  itemOf: (itemId: string) => StashItem | null | undefined, drawOf: (item: StashItem) => CardDraw, loose = false,
): { steps: MembershipStep[]; problems: string[]; joins: number } | null {
  const list = membershipNodes(doc, ids);
  if (!list) return null;
  const steps: MembershipStep[] = [], problems: string[] = [];
  const added = new Map<string, number>();
  let joins = 0;
  const take = (r: MembershipStep | string, name: string, frameId: string | null) => {
    if (typeof r === "string" && !(loose && r === ITEM_LOADING)) return void problems.push(`${name}: ${r}`);
    if (typeof r !== "string") steps.push(r);
    if (frameId) { added.set(frameId, (added.get(frameId) ?? 0) + 1); if (frameId === targetId) joins++; }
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
