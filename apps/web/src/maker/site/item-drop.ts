import { ItemSummarySchema, type ItemSummary } from "@stash/schema";

export const ITEM_DROP_EVENT = "stash:item-drop", ITEM_DROP_ATTR = "data-item-drop";
const latest = new WeakMap<Element, Map<string, symbol>>();

export function beginItemDrop(target: Element) {
  const panel = target.closest("[data-testid=maker-inspector]") ?? target, key = target.getAttribute(ITEM_DROP_ATTR)!;
  const requests = latest.get(panel) ?? new Map<string, symbol>(), request = Symbol();
  latest.set(panel, requests); requests.set(key, request);
  return () => requests.get(key) === request;
}

export function dropOnTarget(under: Element | null, list: readonly ItemSummary[]): boolean {
  const target = under?.closest(`[${ITEM_DROP_ATTR}]`);
  if (!target) return false;
  target.dispatchEvent(new CustomEvent<readonly ItemSummary[]>(ITEM_DROP_EVENT, { detail: list }));
  return true;
}

export const droppedItems = (e: Event): ItemSummary[] => {
  const detail = (e as CustomEvent<unknown>).detail;
  return Array.isArray(detail) ? detail.flatMap((d) => { const s = ItemSummarySchema.safeParse(d); return s.success ? [s.data] : []; }) : [];
};
