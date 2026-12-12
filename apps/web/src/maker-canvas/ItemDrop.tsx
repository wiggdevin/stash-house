"use client";

import { get as getEntity, type ItemNode } from "@stash/doc";
import type { ItemSummary, LayerNode } from "@stash/schema";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type * as Y from "yjs";
import { fetchItem } from "@/canvas/CanvasNode";
import { summaryFromItem } from "@/canvas/summary";
import { beginItemDrop, droppedItems, dropOnTarget, ITEM_DROP_ATTR, ITEM_DROP_EVENT } from "@/maker/site/item-drop";

/** Use the same validated item summaries as the site planner. Return a reason when a drop cannot be used. */
export function ItemDrop({ label, destination = label, onItems, children }: {
  destination?: string;
  label: string;
  onItems: (items: ItemSummary[]) => string | void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const el = ref.current!;
    const receive = (event: Event) => {
      const items = droppedItems(event);
      if (!items.length) return;
      beginItemDrop(el);
      setError(onItems(items) || "");
    };
    el.addEventListener(ITEM_DROP_EVENT, receive);
    return () => el.removeEventListener(ITEM_DROP_EVENT, receive);
  }, [onItems]);
  return (
    <div ref={ref} data-item-drop={destination} role="group" aria-label={label} className="min-w-0 rounded-[10px]">
      {children}
      {error && <p role="alert" className="mt-1 text-xs text-muted-foreground">{error}</p>}
    </div>
  );
}

const ITEM_DRAG_OVER = "stash:item-drag-over";

/** Only a drag that can deliver a library item should light up the Inspector in its own host. */
export function itemDragOver(source: Element | null, pointer: PointerEvent) {
  source?.closest("[data-testid=canvas-host]")?.dispatchEvent(new CustomEvent(ITEM_DRAG_OVER, { detail: pointer }));
}

/**
 * CanvasHost already delivers Assets and canvas drops. Layers captures the pointer on its source button only once
 * a reorder starts. A release outside its list does no reordering, so we can reuse that row's item on the same drop.
 */
export function useInspectorDrops(doc: Y.Doc, frameId: string) {
  const root = useRef<HTMLElement>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setError("");
    const panel = root.current;
    if (!panel) return;
    let active = true;
    let over: Element | null = null;
    let cancelled = false;
    const at = (e: PointerEvent) => {
      const target = document.elementFromPoint?.(e.clientX, e.clientY)?.closest(`[${ITEM_DROP_ATTR}]`);
      return target && panel.contains(target) ? target : null;
    };
    const clear = () => {
      over?.removeAttribute("data-drop-active");
      over = null;
    };
    const start = () => { cancelled = false; setError(""); };
    const cancel = () => { cancelled = true; clear(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") cancel(); };
    const host = panel.closest("[data-testid=canvas-host]");
    const move = (e: Event) => {
      if (cancelled) return;
      const target = at((e as CustomEvent<PointerEvent>).detail);
      if (over === target) return;
      clear();
      over = target;
      over?.setAttribute("data-drop-active", "");
    };
    const release = async (e: PointerEvent) => {
      clear();
      if (cancelled || !(e.target instanceof HTMLElement) || e.pointerType === "touch") return;
      const row = e.target.closest<HTMLElement>("button[data-layer-id]");
      if (!row?.hasPointerCapture?.(e.pointerId) || row.closest("[data-testid=canvas-host]") !== panel.closest("[data-testid=canvas-host]")) return;
      const target = at(e);
      if (!target) return;
      const current = beginItemDrop(target);
      const n = getEntity<ItemNode | LayerNode>(doc, "artboards", row.dataset.layerId!);
      if (!n || n.locked || !(n.type === "layer" || (n.type === "item" && !n.genJobId))) {
        setError("Choose an unlocked library card or media layer.");
        return;
      }
      setError("");
      const item = await fetchItem(n.itemId).catch(() => null);
      if (!active || !current() || !target.isConnected || target.closest("[hidden]")) return;
      if (item) dropOnTarget(target, [summaryFromItem(item)]);
      else setError("Could not load that library item.");
    };
    window.addEventListener("pointerdown", start, true);
    host?.addEventListener(ITEM_DRAG_OVER, move);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", cancel);
    return () => {
      active = false;
      clear();
      window.removeEventListener("pointerdown", start, true);
      host?.removeEventListener(ITEM_DRAG_OVER, move);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", cancel);
    };
  }, [doc, frameId]);
  return { root, error };
}
