"use client";
import { isSitePageView } from "@stash/doc";
import type { FrameNode, SitePageInfo, SiteState } from "@stash/schema";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { SiteApiError } from "./client";
import { useFrameBuiltView } from "./frame-view";
import { siteKey, siteQuery } from "./useSite";

const GONE = new Set([401, 403, 404, 410]);
const GONE_AT = new WeakMap<QueryClient, Map<string, number>>();

export type FramePageProblem = "unavailable" | "page-gone" | "owner-gone";
export type FramePage = { page: SitePageInfo } | { problem: FramePageProblem };

export const owns = (state: SiteState, makeId: string, canvasId: string | undefined, frameId: string): boolean =>
  state.makeId === makeId && canvasId !== undefined && state.canvasId === canvasId && state.frameId === frameId;

export function siteGone(qc: QueryClient, makeId: string): boolean {
  const s = qc.getQueryState(siteKey(makeId));
  return (s?.error instanceof SiteApiError && GONE.has(s.error.status)) || (GONE_AT.get(qc)?.get(makeId) ?? -1) >= (s?.dataUpdatedAt ?? 0);
}

export const drawableState = (qc: QueryClient, makeId: string): SiteState | null =>
  siteGone(qc, makeId) ? null : (qc.getQueryData<SiteState>(siteKey(makeId)) ?? null);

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

export function useBuiltCover(frameId: string, makeId: string | null, source: boolean): boolean {
  const on = useFrameBuiltView(frameId) && source && !!makeId;
  const { data, error, gone } = useSiteBinding(on ? makeId : null);
  return on && (gone || (!data && !!error) || (!!data && data.rev >= 1));
}

export function shownPage(state: SiteState | null, makeId: string, canvasId: string | undefined, frameId: string, chosen: string): SitePageInfo | null {
  if (!state || state.rev < 1 || !owns(state, makeId, canvasId, frameId)) return null;
  const page = state.pages.find((p) => p.path === chosen) ?? state.pages.find((p) => p.path === "index");
  return page && page.file === `${page.path}.html` ? page : null;
}

export function resolveFramePage(state: SiteState, frame: FrameNode, canvasId: string | undefined, chosen: string, ownerOf: (frameId: string) => FrameNode | undefined): FramePage {
  if (!isSitePageView(frame)) {
    const page = frame.makeId ? shownPage(state, frame.makeId, canvasId, frame.id, chosen) : null;
    return page ? { page } : { problem: "unavailable" };
  }
  if (!viewOwner(state, frame, canvasId, ownerOf)) return { problem: "owner-gone" };
  const page = state.rev >= 1 ? state.pages.find((p) => p.path === frame.sitePage) : undefined;
  return page && page.file === `${page.path}.html` ? { page } : { problem: "page-gone" };
}

export function viewOwner(state: SiteState, frame: FrameNode, canvasId: string | undefined, ownerOf: (frameId: string) => FrameNode | undefined): FrameNode | null {
  if (!frame.makeId || state.makeId !== frame.makeId || canvasId === undefined || state.canvasId !== canvasId) return null;
  const own = ownerOf(state.frameId);
  return own && own.makeType === "site" && !isSitePageView(own) && own.makeId === frame.makeId ? own : null;
}
