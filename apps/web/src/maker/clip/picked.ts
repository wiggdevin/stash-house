"use client";
/** Tray picks with their library items (kind, title), for "add to clip" and "apply recipe". */
import type { StashItem } from "@stash/schema";
import { useQueries } from "@tanstack/react-query";
import { fetchItem, itemQueryKey } from "@/canvas/CanvasNode";
import { usePicks } from "../picks";

export const MEDIA_KINDS = new Set(["image", "video", "motion"]);
export const RECIPE_KINDS = new Set(["recipe", "editing-tactic"]);

export interface Picked {
  itemId: string;
  part: string | null;
  item: StashItem | null | undefined;
}

export function usePicked(canvasId: string): Picked[] {
  const picks = usePicks(canvasId);
  const results = useQueries({ queries: picks.map((p) => ({ queryKey: itemQueryKey(p.itemId), queryFn: ({ signal }: { signal: AbortSignal }) => fetchItem(p.itemId, signal), staleTime: 60_000 })) });
  return picks.map((p, i) => ({ itemId: p.itemId, part: p.part ?? null, item: results[i]?.data }));
}

/** image | video for the clip, or null when it cannot be a segment. A part (assets[n]) counts as media. */
export function clipKindOf(p: Picked): "image" | "video" | null {
  const k = p.item?.kind;
  if (!k) return null;
  if (k === "video" || k === "motion") return "video";
  if (k === "image") return "image";
  return p.part?.startsWith("assets[") ? "image" : null;
}
