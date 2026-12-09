"use client";
/**
 * Whether a frame's make can be trusted (S1, shared with the S2a frame bar by review W6). One rule for every surface
 * that reads a frame's site from the cache:
 * - owned: the state is this make's, on this canvas, for this frame (the makes table owns a make by canvas and
 *   frame);
 * - gone: the make answered a definitive refusal (401, 403, 404, 410). The query keeps its old data after any error,
 *   so a later transient error would bring a refused make back; it counts again only after a state answer newer
 *   than the refusal. Kept per query client, outside components, so it survives culling and remounts.
 */
import { isSitePageView } from "@stash/doc";
import type { FrameNode, SitePageInfo, SiteState } from "@stash/schema";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { SiteApiError } from "./client";
import { useFrameBuiltView } from "./frame-view";
import { siteKey, siteQuery } from "./useSite";

const GONE = new Set([401, 403, 404, 410]);
const GONE_AT = new WeakMap<QueryClient, Map<string, number>>();

export function owns(state: SiteState, makeId: string, canvasId: string | undefined, frameId: string): boolean {
  return state.makeId === makeId && canvasId !== undefined && state.canvasId === canvasId && state.frameId === frameId;
}

/** Whether a make counts as gone now, read from the cache outside render (the Interact gate). Same rule as below. */
export function siteGone(qc: QueryClient, makeId: string): boolean {
  const s = qc.getQueryState(siteKey(makeId));
  const now = s?.error instanceof SiteApiError && GONE.has(s.error.status);
  return now || (GONE_AT.get(qc)?.get(makeId) ?? -1) >= (s?.dataUpdatedAt ?? 0);
}

/** The cached state a frame may draw: null while the make is gone (what FrameSiteBuild and the device views draw). */
export function drawableState(qc: QueryClient, makeId: string): SiteState | null {
  return siteGone(qc, makeId) ? null : (qc.getQueryData<SiteState>(siteKey(makeId)) ?? null);
}

/** The site query of a frame's make (none for null) and whether the make is gone. */
export function useSiteBinding(makeId: string | null) {
  const qc = useQueryClient();
  const { data, error, dataUpdatedAt, errorUpdatedAt, isPending } = useQuery({ ...siteQuery(makeId ?? "none"), enabled: !!makeId });
  const goneNow = !!makeId && error instanceof SiteApiError && GONE.has(error.status);
  useEffect(() => {
    if (!goneNow || !makeId) return;
    const seen = GONE_AT.get(qc) ?? new Map<string, number>();
    seen.set(makeId, errorUpdatedAt);
    GONE_AT.set(qc, seen);
  }, [qc, makeId, goneNow, errorUpdatedAt]);
  const gone = goneNow || (!!makeId && (GONE_AT.get(qc)?.get(makeId) ?? -1) >= dataUpdatedAt);
  return { data: makeId ? (data ?? null) : null, error: makeId ? error : null, gone, loading: !!makeId && isPending && !error };
}

/**
 * Whether a source frame's layers sit under its drawn build now (Built view, review W5): the same cases in which
 * FrameSiteBuild draws its opaque cover. Covered layers leave the tab order (inert); Source brings them back.
 */
export function useBuiltCover(frameId: string, makeId: string | null, source: boolean): boolean {
  const on = useFrameBuiltView(frameId) && source && !!makeId;
  const { data, error, gone } = useSiteBinding(on ? makeId : null);
  return on && (gone || (!data && !!error) || (!!data && data.rev >= 1));
}

/**
 * The page a frame's build shows now (S2b): the frame's chosen page (frame-view.ts), else the home page, only from a
 * state this canvas and frame own with a built rev, and only when the page has its canonical file. Null: nothing is
 * drawn. FrameSiteBuild, the device views and the Interact gate share this rule.
 */
export function shownPage(state: SiteState | null, makeId: string, canvasId: string | undefined, frameId: string, chosen: string): SitePageInfo | null {
  if (!state || state.rev < 1 || !owns(state, makeId, canvasId, frameId)) return null;
  const page = state.pages.find((p) => p.path === chosen) ?? state.pages.find((p) => p.path === "index");
  return page && page.file === `${page.path}.html` ? page : null;
}

/** Why a frame draws no page: no build here (owner), its page left the site, or its site's owner frame is not here. */
export type FramePageProblem = "unavailable" | "page-gone" | "owner-gone";
export type FramePage = { page: SitePageInfo } | { problem: FramePageProblem };

/**
 * The one page rule (S3a-2a decision 11) for the frame body, device views, the bar and Interact. An owner frame keeps
 * `shownPage`. A page view (presentation only) draws its own `sitePage` from a built state of its make on this canvas,
 * and only while the state's owner frame is here: a site frame, not a view, of the same make. A page that left the
 * site is named, never replaced by the home page.
 */
export function resolveFramePage(
  state: SiteState,
  frame: FrameNode,
  canvasId: string | undefined,
  chosen: string,
  ownerOf: (frameId: string) => FrameNode | undefined,
): FramePage {
  if (!isSitePageView(frame)) {
    const page = frame.makeId ? shownPage(state, frame.makeId, canvasId, frame.id, chosen) : null;
    return page ? { page } : { problem: "unavailable" };
  }
  if (!viewOwner(state, frame, canvasId, ownerOf)) return { problem: "owner-gone" };
  const page = state.rev >= 1 ? state.pages.find((p) => p.path === frame.sitePage) : undefined;
  return page && page.file === `${page.path}.html` ? { page } : { problem: "page-gone" };
}

/** A page view's verified owner frame: the state's frame on this canvas, a site frame (not a view) of the same make. */
export function viewOwner(state: SiteState, frame: FrameNode, canvasId: string | undefined, ownerOf: (frameId: string) => FrameNode | undefined): FrameNode | null {
  if (!frame.makeId || state.makeId !== frame.makeId || canvasId === undefined || state.canvasId !== canvasId) return null;
  const own = ownerOf(state.frameId);
  return own && own.makeType === "site" && !isSitePageView(own) && own.makeId === frame.makeId ? own : null;
}
