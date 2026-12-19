"use client";
import { generationTarget, get as getEntity } from "@stash/doc";
import type { CanvasItemNode, LayerNode, StashItem } from "@stash/schema";
import { useQuery } from "@tanstack/react-query";
import { WandSparkles } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type * as Y from "yjs";
import { fetchItem, itemQueryKey } from "@/canvas/CanvasNode";
import { RAIL_BUTTON, railMenuPlace } from "@/canvas/sidebar/CanvasRail";
import { useAgentCapabilities } from "./capabilities";
import { ACTION_LABEL, actionsFor, type RecipeAction, type RecipeAnchor } from "./recipe";

export interface RecipeRequest { canvasId: string; action: RecipeAction; anchor: RecipeAnchor; item: StashItem | null; }
const listeners = new Set<(r: RecipeRequest) => void>();
export const onRecipeRequest = (l: (r: RecipeRequest) => void) => (listeners.add(l), () => void listeners.delete(l));
export const requestRecipe = (r: RecipeRequest) => listeners.forEach((l) => l(r));
export const anchorKeyOf = (a: RecipeAnchor | string | null | undefined): string => a && typeof a !== "string" ? JSON.stringify([a.nodeId, a.itemId, a.part, a.frameId]) : "";

export function recipeAnchor(doc: Y.Doc | null, selectedIds: readonly string[], nodes: ReadonlyMap<string, CanvasItemNode>): RecipeAnchor | string {
  if (selectedIds.length !== 1) return "select one image";
  const id = selectedIds[0]!, card = nodes.get(id);
  if (card) return card.genStatus ? (card.genStatus === "failure" ? "this generation failed" : "this image is still generating") : card.itemKind !== "image" ? "select one image" : { nodeId: card.id, itemId: card.itemId, part: card.part ?? null, frameId: null, title: card.cache.title || card.name || "" };
  const layer = doc ? getEntity<LayerNode>(doc, "artboards", id) : null;
  return layer?.type === "layer" && layer.mediaKind === "image" && layer.parentId ? { nodeId: layer.id, itemId: layer.itemId, part: layer.part ?? null, frameId: layer.parentId, title: layer.name || "" } : "select one image";
}

export function RecipeMenu({ canvasId, doc, selectedIds, nodes, narrow, side }: { canvasId: string; doc: Y.Doc | null; selectedIds: readonly string[]; nodes: ReadonlyMap<string, CanvasItemNode>; narrow: boolean; side?: number }) {
  const [place, setPlace] = useState<ReturnType<typeof railMenuPlace> | null>(null), capabilities = useAgentCapabilities();
  const anchor = recipeAnchor(doc, selectedIds, nodes), ok = typeof anchor !== "string", [open, setOpen] = useState(false);
  const menuId = useId(), btn = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  const q = useQuery({ queryKey: itemQueryKey(ok ? anchor.itemId : ""), queryFn: () => fetchItem((anchor as RecipeAnchor).itemId), enabled: ok && open, retry: false, staleTime: 60_000 });
  const anchorKey = anchorKeyOf(anchor), loaded = ok && q.isFetched;
  useEffect(() => setOpen(false), [anchorKey]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false); };
    const onResize = () => { if (menu.current?.contains(document.activeElement)) btn.current?.focus(); setOpen(false); };
    window.addEventListener("pointerdown", onDown, true); window.addEventListener("resize", onResize);
    return () => { window.removeEventListener("pointerdown", onDown, true); window.removeEventListener("resize", onResize); };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    ((loaded ? menu.current?.querySelector<HTMLElement>("[role=menuitem]:not([aria-disabled=true])") : null) ?? menu.current)?.focus();
  }, [open, loaded]);

  if (!capabilities.generation || (!ok && narrow)) return null;
  const label = ok ? "Make from this" : `Make from this (${anchor})`, record = q.data?.provenance.generation ?? null, frameId = ok ? anchor.frameId : null;
  const target = frameId && doc ? generationTarget(doc, frameId) : null, refusal = target && !target.ok ? target.reason : null;
  const state: "ok" | "none" | "unavailable" | "gone" = !loaded ? "ok" : q.isError ? "unavailable" : q.data === null ? "gone" : record ? "ok" : "none";
  const actions = loaded && state !== "gone" ? actionsFor(record, !!frameId, refusal) : [];
  const close = () => { setOpen(false); btn.current?.focus(); };
  const pick = (action: RecipeAction) => { if (ok) { close(); requestRecipe({ canvasId, action, anchor, item: q.data ?? null }); } };

  return (
    <div className="relative shrink-0">
      <button ref={btn} type="button" data-testid="canvas-tool-recipe" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} disabled={!ok}
        onClick={() => { if (side !== undefined) setPlace(railMenuPlace(btn.current, side, 260)); setOpen((o) => !o); }}
        onKeyDown={(e) => { if (e.key === "Escape" && open) { e.preventDefault(); e.stopPropagation(); setOpen(false); } }} className={RAIL_BUTTON}>
        <WandSparkles className="size-4" aria-hidden />
      </button>
      {open && ok && typeof document !== "undefined" && createPortal(
        <div ref={menu} id={menuId} role="menu" aria-label="Make from this" aria-busy={!loaded || undefined} tabIndex={-1} data-testid="recipe-menu" data-hotkey-boundary
          onBlur={(e) => { const to = e.relatedTarget as Node | null; if (to && !menu.current?.contains(to) && !btn.current?.contains(to)) setOpen(false); }}
          onKeyDown={(e) => {
            const list = [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])], i = list.indexOf(document.activeElement as HTMLElement);
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
            else if (e.key === "Tab") setOpen(false);
            else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus(); }
          }}
          style={side !== undefined && place ? { ...place, bottom: "auto", translate: "none", width: `min(300px, calc(100vw - ${place.left + 12}px))` } : undefined}
          className="fixed bottom-20 left-1/2 z-[65] w-[min(300px,calc(100vw-32px))] -translate-x-1/2 overflow-y-auto rounded-2xl bg-gray-950 p-1.5 shadow-2xl ring-1 ring-white/[.06] outline-none motion-safe:animate-[chip-in_180ms_cubic-bezier(.25,.25,0,1)]">
          {!loaded ? <p className="px-2.5 py-2 text-[13px] text-muted-foreground" role="status">Reading the picture…</p> : <>
            {state === "none" ? <p data-testid="recipe-none" className="px-2.5 pt-1.5 pb-1 text-[13px] text-muted-foreground">No recipe: not a generated image</p>
              : state === "unavailable" ? <p data-testid="recipe-unavailable" role="status" className="px-2.5 pt-1.5 pb-1 text-[13px] text-amber-200">Could not read this picture&apos;s recipe</p>
              : state === "gone" ? <p data-testid="recipe-gone" role="status" className="px-2.5 py-2 text-[13px] text-muted-foreground">This picture is no longer in the library</p> : null}
            {refusal && state !== "gone" && <p data-testid="recipe-refusal" className="px-2.5 pt-1 pb-1 text-[13px] text-amber-200">This frame cannot take a picture now: {refusal}</p>}
            {actions.map((a) => (
              <button key={a.action} type="button" role="menuitem" tabIndex={-1} data-testid={`recipe-${a.action}`} aria-disabled={!a.enabled || undefined}
                title={a.enabled ? undefined : `${ACTION_LABEL[a.action]}: ${a.hint}`} onClick={() => a.enabled && pick(a.action)}
                className="flex h-[34px] w-full items-center justify-between gap-3 rounded-[10px] px-2.5 text-left text-[15px] leading-[22px] text-foreground transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] outline-none hover:bg-gray-900 focus-visible:bg-gray-900 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gray-400 aria-disabled:cursor-not-allowed aria-disabled:text-gray-500 aria-disabled:hover:bg-transparent max-sm:h-11 pointer-coarse:h-11">
                <span className="truncate">{ACTION_LABEL[a.action]}</span><span className="shrink-0 text-[13px] text-muted-foreground">{a.hint}</span>
              </button>
            ))}
          </>}
        </div>,
        document.body,
      )}
    </div>
  );
}
