"use client";
/**
 * "Make from this" (W2-3, owner: Agent-B; DESIGN.md "Recipe actions"): one canvas toolbar tool for exactly one selected
 * image, a free image card or an image layer in a frame. Its menu offers the actions the picture's record allows
 * (recipe.ts `actionsFor`); a pick hands the action to this canvas's agent layer (`onRecipeRequest`), which opens the
 * make bar pre-filled. The menu itself starts nothing and spends nothing. Menu look and keys: NewFrameMenu's.
 */
import { generationTarget, get as getEntity } from "@stash/doc";
import type { CanvasItemNode, LayerNode, StashItem } from "@stash/schema";
import { useQuery } from "@tanstack/react-query";
import { WandSparkles } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type * as Y from "yjs";
import { fetchItem, itemQueryKey } from "@/canvas/CanvasNode";
import { railMenuPlace } from "@/canvas/layout";
import { useAgentCapabilities } from "./capabilities";
import { ACTION_LABEL, actionsFor, type RecipeAction, type RecipeAnchor } from "./recipe";

export interface RecipeRequest {
  canvasId: string;
  action: RecipeAction;
  anchor: RecipeAnchor;
  item: StashItem | null;
}

const listeners = new Set<(r: RecipeRequest) => void>();
/** The agent layer listens; the toolbar menu asks. One canvas page has one of each. */
export function onRecipeRequest(l: (r: RecipeRequest) => void): () => void {
  listeners.add(l);
  return () => void listeners.delete(l);
}
export function requestRecipe(r: RecipeRequest): void {
  listeners.forEach((l) => l(r));
}

/** The anchor's identity (B2): node, item, part and frame. Another value means another picture, or none. */
export const anchorKeyOf = (a: RecipeAnchor | string | null | undefined): string =>
  a && typeof a !== "string" ? JSON.stringify([a.nodeId, a.itemId, a.part, a.frameId]) : "";

/** The one selected picture the actions can start from, or null (with why, for the tool's label). */
export function recipeAnchor(doc: Y.Doc | null, selectedIds: readonly string[], nodes: ReadonlyMap<string, CanvasItemNode>): RecipeAnchor | string {
  if (selectedIds.length !== 1) return "select one image";
  const id = selectedIds[0]!;
  const card = nodes.get(id);
  if (card) {
    if (card.genStatus) return card.genStatus === "failure" ? "this generation failed" : "this image is still generating";
    if (card.itemKind !== "image") return "select one image";
    return { nodeId: card.id, itemId: card.itemId, part: card.part ?? null, frameId: null, title: card.cache.title || card.name || "" };
  }
  const layer = doc ? getEntity<LayerNode>(doc, "artboards", id) : null;
  if (layer?.type === "layer" && layer.mediaKind === "image" && layer.parentId) {
    return { nodeId: layer.id, itemId: layer.itemId, part: layer.part ?? null, frameId: layer.parentId, title: layer.name || "" };
  }
  return "select one image";
}

export function RecipeMenu({ canvasId, doc, selectedIds, nodes, narrow, side }: { canvasId: string; doc: Y.Doc | null; selectedIds: readonly string[]; nodes: ReadonlyMap<string, CanvasItemNode>; narrow: boolean; side?: number }) {
  // Beside the canvas rail (its right edge, `side`), level with the tool; without it, centred 80px above the bottom.
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const capabilities = useAgentCapabilities();
  const anchor = recipeAnchor(doc, selectedIds, nodes);
  const ok = typeof anchor !== "string";
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // The same query key as the canvas card's own item read, so the record usually comes from the cache.
  const q = useQuery({ queryKey: itemQueryKey(ok ? anchor.itemId : ""), queryFn: () => fetchItem((anchor as RecipeAnchor).itemId), enabled: ok && open, retry: false, staleTime: 60_000 });
  const anchorKey = anchorKeyOf(anchor);
  useEffect(() => setOpen(false), [anchorKey]);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false);
    };
    // Its place was measured beside the tool at open: a resize closes it, focus back on the tool (review rail WARN 7).
    const resize = () => {
      if (menu.current?.contains(document.activeElement)) btn.current?.focus();
      setOpen(false);
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("resize", resize);
    };
  }, [open]);
  const loaded = ok && q.isFetched;
  // Focus goes into the menu as it opens (W8): while it reads, the menu itself holds focus, so Escape and the canvas
  // keys stay inside its boundary; once read, the first action takes it.
  useEffect(() => {
    if (!open) return;
    const first = loaded ? menu.current?.querySelector<HTMLElement>("[role=menuitem]:not([aria-disabled=true])") : null;
    (first ?? menu.current)?.focus();
  }, [open, loaded]);
  if (!capabilities.generation) return null;
  if (!ok && narrow) return null;
  const label = ok ? "Make from this" : `Make from this (${anchor})`;
  const record = q.data?.provenance.generation ?? null;
  const frameId = ok ? anchor.frameId : null;
  // A frame that cannot take a picture now (locked, a site, another make's) turns every action off with its reason (W4).
  const target = frameId && doc ? generationTarget(doc, frameId) : null;
  const refusal = target && !target.ok ? target.reason : null;
  // W1: a lookup that failed is not "no record"; an item gone is neither.
  const state: "ok" | "none" | "unavailable" | "gone" = !loaded ? "ok" : q.isError ? "unavailable" : q.data === null ? "gone" : record ? "ok" : "none";
  const actions = loaded && state !== "gone" ? actionsFor(record, !!frameId, refusal) : [];
  const items = () => [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
  const close = () => {
    setOpen(false);
    btn.current?.focus();
  };
  const pick = (action: RecipeAction) => {
    if (!ok) return;
    setOpen(false);
    btn.current?.focus();
    requestRecipe({ canvasId, action, anchor, item: q.data ?? null });
  };
  return (
    <div className="relative shrink-0">
      <button
        ref={btn}
        type="button"
        data-testid="canvas-tool-recipe"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={!ok}
        onClick={() => {
          if (side !== undefined) setPlace(railMenuPlace(btn.current?.getBoundingClientRect(), side, window.innerHeight, 260));
          setOpen((o) => !o);
        }}
        onKeyDown={(e) => {
          // Escape on the tool with its menu open closes the menu only; the canvas keeps its selection (W8).
          if (e.key !== "Escape" || !open) return;
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
        }}
        className="grid size-11 place-items-center rounded-full text-foreground hover:bg-gray-800 disabled:opacity-35 disabled:hover:bg-transparent aria-expanded:bg-gray-800 sm:size-9"
      >
        <WandSparkles className="size-4" aria-hidden />
      </button>
      {open && ok && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={menu}
              id={menuId}
              role="menu"
              aria-label="Make from this"
              aria-busy={!loaded || undefined}
              tabIndex={-1}
              data-testid="recipe-menu"
              data-hotkey-boundary
              onBlur={(e) => {
                // Tab or a click elsewhere takes focus out of the menu: it closes (W8).
                const to = e.relatedTarget as Node | null;
                if (to && (menu.current?.contains(to) || btn.current?.contains(to))) return;
                if (to) setOpen(false);
              }}
              onKeyDown={(e) => {
                const list = items();
                const i = list.indexOf(document.activeElement as HTMLElement);
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  close();
                } else if (e.key === "Tab") {
                  setOpen(false);
                } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
                }
              }}
              style={side !== undefined && place ? { left: place.left, top: place.top, bottom: "auto", translate: "none", width: `min(300px, calc(100vw - ${place.left + 12}px))` } : undefined}
              className="fixed bottom-20 left-1/2 z-50 w-[min(300px,calc(100vw-32px))] -translate-x-1/2 rounded-2xl bg-gray-950 p-1.5 shadow-2xl outline-none motion-safe:animate-[chip-in_180ms_cubic-bezier(.25,.25,0,1)]"
            >
              {!loaded ? (
                <p className="px-2.5 py-2 text-[13px] text-muted-foreground" role="status">
                  Reading the picture…
                </p>
              ) : (
                <>
                  {state === "none" ? (
                    <p data-testid="recipe-none" className="px-2.5 pt-1.5 pb-1 text-[13px] text-muted-foreground">
                      No recipe: not a generated image
                    </p>
                  ) : state === "unavailable" ? (
                    <p data-testid="recipe-unavailable" role="status" className="px-2.5 pt-1.5 pb-1 text-[13px] text-amber-200">
                      Could not read this picture&apos;s recipe
                    </p>
                  ) : state === "gone" ? (
                    <p data-testid="recipe-gone" role="status" className="px-2.5 py-2 text-[13px] text-muted-foreground">
                      This picture is no longer in the library
                    </p>
                  ) : null}
                  {refusal && state !== "gone" ? (
                    <p data-testid="recipe-refusal" className="px-2.5 pt-1 pb-1 text-[13px] text-amber-200">
                      This frame cannot take a picture now: {refusal}
                    </p>
                  ) : null}
                  {actions.map((a) => (
                    <button
                      key={a.action}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      data-testid={`recipe-${a.action}`}
                      aria-disabled={!a.enabled || undefined}
                      title={a.enabled ? undefined : `${ACTION_LABEL[a.action]}: ${a.hint}`}
                      onClick={() => (a.enabled ? pick(a.action) : undefined)}
                      className="flex h-[34px] w-full items-center justify-between gap-3 rounded-[10px] px-2.5 text-left text-[15px] leading-[22px] text-foreground transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] outline-none hover:bg-gray-900 focus-visible:bg-gray-900 aria-disabled:cursor-not-allowed aria-disabled:text-gray-500 aria-disabled:hover:bg-transparent pointer-coarse:h-11"
                    >
                      <span className="truncate">{ACTION_LABEL[a.action]}</span>
                      <span className="shrink-0 text-[13px] text-muted-foreground">{a.hint}</span>
                    </button>
                  ))}
                </>
              )}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
