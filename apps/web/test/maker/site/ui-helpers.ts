import type { FrameNode, SitePlan, SiteState, SiteVersion } from "@stash/schema";
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup } from "@testing-library/react";
import { vi } from "vitest";
import { __resetFrameViews } from "@/maker/site/frame-view";
import { __resetInteract } from "@/maker/site/interact";
import { setSiteSelection } from "@/maker/site/selection-store";
import { __resetFrameStarts } from "@/maker/site/start";

export const makeQc = () => new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false, staleTime: Infinity } } });
export const jsonRes = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
export const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
export const EMPTY_PLAN: SitePlan = { sections: [], palette: null, fontItemIds: [], mode: "static" };
export const HOME_PAGE = [{ path: "index", title: "Home", file: "index.html" }];
export const TWO_PAGES = [...HOME_PAGE, { path: "about", title: "About", file: "about.html" }];

export const siteFrame = (id: string, extra: Partial<FrameNode> = {}): FrameNode => ({
  id, type: "frame", name: `Site ${id}`, orderIndex: "a0", left: 720, top: 450, width: 1440, height: 900,
  scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, parentId: null, makeType: "site",
  presetId: "site-desktop", background: "#ffffff", makeId: null, ...extra,
}) as FrameNode;

export const siteVer = (rev: number, extra: Partial<SiteVersion> = {}): SiteVersion => ({
  rev, kind: rev === 1 ? "build" : "edit", createdAt: new Date().toISOString(), note: rev === 1 ? "Built 1 page" : "Edited",
  pages: HOME_PAGE, bytes: 1000, fromRev: null, warnings: [], source: rev === 1 ? "spec" : null, ...extra,
}) as SiteVersion;

export const siteStateOf = (makeId: string, frameId: string, extra: Partial<SiteState> = {}): SiteState => ({
  makeId, title: "Site", canvasId: "c1", frameId, rev: 1, pages: HOME_PAGE,
  versions: [siteVer(1)], spec: null, lastExport: null, ...extra,
}) as unknown as SiteState;

export function resetSiteUi() {
  cleanup();
  __resetFrameStarts();
  __resetInteract();
  __resetFrameViews();
  setSiteSelection(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}
