import type { SiteState, SiteVersion } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { siteController, useSiteCommands } from "@/maker/site/controller";
import { registerCanvasChat, startInFrame } from "@/maker/site/start";
import { siteKey, useSite } from "@/maker/site/useSite";
import { HOME_PAGE, jsonRes, resetSiteUi, siteVer } from "./ui-helpers";

const MAKE = `m_${"a".repeat(32)}`;
const OTHER = `m_${"b".repeat(32)}`;
const ver = (rev: number, kind: SiteVersion["kind"], extra: Partial<SiteVersion> = {}) =>
  siteVer(rev, { kind, createdAt: new Date(Date.now() - rev * 60_000).toISOString(), note: kind === "build" ? "Built 1 page" : "Edited 1 text", source: kind === "build" ? "canvas" : null, ...extra });
const state = (rev: number, versions: SiteVersion[], makeId = MAKE): SiteState =>
  ({ makeId, title: "Drop", canvasId: "c1", frameId: "f1", rev, pages: rev ? HOME_PAGE : [], versions, spec: null, lastExport: null });

type Call = { url: string; method: string; body: unknown };
function mockFetch(handler: (c: Call) => { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const call = { url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    const r = await handler(call);
    return jsonRes(r.body, r.status ?? 200);
  }));
  return calls;
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  return { promise: new Promise<T>((r) => (resolve = r)), resolve };
}
const posts = (calls: Call[], suffix: string) => calls.filter((c) => c.method === "POST" && c.url.endsWith(suffix));
function setup(seed?: SiteState) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
  if (seed) qc.setQueryData(siteKey(seed.makeId), seed);
  return { qc, wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> };
}

afterEach(() => { vi.useRealTimers(); __resetAgentStores(); resetSiteUi(); });

describe("site action controller", () => {
  it("dedupes concurrent builds, blocks overlapping export, and exports the shown rev folder", async () => {
    const hold = deferred<{ body: unknown }>();
    const calls = mockFetch((c) => (c.method === "POST" && c.url.endsWith("/site/build") ? hold.promise : { body: { rev: 2, folder: "/x/export/site-r2", files: ["index.html", "styles.css"], bytes: 99 } }));
    const { qc, wrapper } = setup(state(1, [ver(1, "build")]));
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    const panel = renderHook(() => useSiteCommands(MAKE), { wrapper });
    let a!: Promise<unknown>;
    let b!: Promise<unknown>;
    act(() => { a = bar.result.current.build(); b = panel.result.current.build(); });
    expect([bar.result.current.pending, panel.result.current.pending, panel.result.current.busy]).toEqual(["build-canvas", "build-canvas", true]);
    let exp: unknown = "unset";
    await act(async () => void (exp = await panel.result.current.exportSite()));
    expect(exp).toBeNull();
    expect(posts(calls, "/site/export")).toHaveLength(0);
    await act(async () => hold.resolve({ body: { state: state(2, [ver(2, "build"), ver(1, "build")]), version: ver(2, "build") } }));
    await act(async () => void (await Promise.all([a, b])));
    expect(posts(calls, "/site/build")).toHaveLength(1);
    expect(posts(calls, "/site/build")[0]!.body).toEqual({ source: "canvas", expectRev: 1 });
    expect(qc.getQueryData<SiteState>(siteKey(MAKE))!.rev).toBe(2);
    await waitFor(() => expect(bar.result.current.busy).toBe(false));
    await act(async () => void (await bar.result.current.exportSite()));
    expect(posts(calls, "/site/export")).toHaveLength(1);
    expect(posts(calls, "/site/export")[0]!.body).toEqual({ rev: 2 });
    expect(calls.some((c) => c.url.includes("png"))).toBe(false);
  });

  it("persists running export across unmount, keeps newest export, and prunes idle removed entries", async () => {
    const hold = deferred<{ body: unknown }>();
    mockFetch((c) => (c.method === "POST" ? hold.promise : { body: state(1, [ver(1, "build")]) }));
    const { qc, wrapper } = setup(state(1, [ver(1, "build")]));
    const first = renderHook(() => useSiteCommands(MAKE), { wrapper });
    act(() => void first.result.current.exportSite());
    first.unmount();
    const again = renderHook(() => useSiteCommands(MAKE), { wrapper });
    expect(again.result.current.pending).toBe("export");
    act(() => qc.removeQueries({ queryKey: siteKey(MAKE) }));
    expect(siteController(qc).get(MAKE).pending).toBe("export");
    await act(async () => hold.resolve({ body: { rev: 1, folder: "/x/export/site-r1", files: ["index.html"], bytes: 10 } }));
    await waitFor(() => expect(again.result.current.pending).toBeNull());
    expect(again.result.current.lastExport?.folder).toBe("/x/export/site-r1");
    expect(siteController(qc).get(OTHER).pending).toBeNull();

    mockFetch(() => ({ status: 500, body: { error: "The build failed" } }));
    qc.setQueryData(siteKey(OTHER), state(1, [ver(1, "build")], OTHER));
    const o = renderHook(() => useSiteCommands(OTHER), { wrapper });
    await act(async () => void (await o.result.current.build()));
    expect(o.result.current.error).toBe("The build failed");
    act(() => qc.removeQueries({ queryKey: siteKey(OTHER) }));
    expect(siteController(qc).get(OTHER).error).toBeNull();

    const stored = { ...state(3, [ver(3, "build")]), lastExport: { rev: 3, folder: "/x/export/site-r3", files: 2, bytes: 20 } };
    mockFetch((c) => (c.method === "POST" ? { body: { rev: 2, folder: "/x/export/site-r2", files: ["index.html"], bytes: 10 } } : { body: stored }));
    qc.setQueryData(siteKey(MAKE), stored);
    const s = renderHook(() => useSite(MAKE), { wrapper });
    await act(async () => void (await s.result.current.exportSite(2)));
    expect(s.result.current.lastExport?.rev).toBe(3);
  });

  it("shares rebuild confirm across surfaces, lapses/cancels/drops on rev change, and guards stale rev confirm", async () => {
    vi.useFakeTimers();
    const edited = state(2, [ver(2, "edit"), ver(1, "build")]);
    const calls = mockFetch((c) => (c.method === "POST" ? { body: { state: state(3, [ver(3, "build"), ver(2, "edit"), ver(1, "build")]), version: ver(3, "build") } } : { body: edited }));
    const { qc, wrapper } = setup(edited);
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    const panel = renderHook(() => useSiteCommands(MAKE), { wrapper });
    let a: unknown;
    let b: unknown;
    await act(async () => void ((a = await bar.result.current.build()), (b = await panel.result.current.build())));
    expect([a, b, panel.result.current.confirm]).toEqual(["confirm", "confirm", 1]);
    await act(async () => void (b = await panel.result.current.press(2)));
    expect(b).toBe("confirm");
    act(() => vi.advanceTimersByTime(5_000));
    expect(bar.result.current.confirm).toBe(0);

    await act(async () => void (await panel.result.current.build()));
    act(() => panel.result.current.cancelConfirm());
    expect(bar.result.current.confirm).toBe(0);

    await act(async () => void (await bar.result.current.build()));
    act(() => vi.advanceTimersByTime(500));
    await act(async () => void (b = await panel.result.current.confirmBuild(1)));
    expect(b).toBeNull();
    expect(posts(calls, "/site/build")).toHaveLength(0);
    await act(async () => void (await panel.result.current.press(2)));
    expect(posts(calls, "/site/build")).toHaveLength(1);
    expect(posts(calls, "/site/build")[0]!.body).toEqual({ source: "canvas", expectRev: 2 });

    act(() => void qc.setQueryData(siteKey(MAKE), state(4, [ver(4, "edit"), ver(3, "build")])));
    await act(async () => void (await bar.result.current.build()));
    expect(bar.result.current.confirm).toBe(1);
    act(() => void qc.setQueryData(siteKey(MAKE), state(5, [ver(5, "edit"), ver(4, "edit"), ver(3, "build")])));
    expect(bar.result.current.confirm).toBe(0);
  });

  it("handles 409 conflict refresh success and failure", async () => {
    const hold = deferred<{ body: unknown }>();
    mockFetch((c) => (c.method === "POST" ? { status: 409, body: { error: "The site changed", rev: 3 } } : hold.promise));
    const { qc, wrapper } = setup(state(1, [ver(1, "build")]));
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    const panel = renderHook(() => useSiteCommands(MAKE), { wrapper });
    await act(async () => void (await bar.result.current.build()));
    expect(panel.result.current.error).toBe("The site changed. Refreshing its version…");
    expect(bar.result.current.error).toBe(panel.result.current.error);
    await act(async () => hold.resolve({ body: state(3, [ver(3, "build")]) }));
    await waitFor(() => expect(panel.result.current.error).toBe("The site changed. The newest version (rev 3) is loaded now; check it, then try again."));
    expect(qc.getQueryData<SiteState>(siteKey(MAKE))!.rev).toBe(3);
    act(() => panel.result.current.clearError());
    expect(bar.result.current.error).toBeNull();

    mockFetch((c) => (c.method === "POST" ? { status: 409, body: { error: "The site changed", rev: 3 } } : { status: 500, body: { error: "the store is down" } }));
    await act(async () => void (await bar.result.current.build()));
    await waitFor(() => expect(bar.result.current.error).toMatch(/^The site changed, and refreshing it failed: .+\. Reload the page\.$/));
  });

  it("blocks actions during active chat start, repeats spec builds, and dedupes/reports frame starts", async () => {
    const calls = mockFetch((c) => (c.url.endsWith("/api/agent/chat") ? new Promise<never>(() => {}) : { body: state(1, [ver(1, "build")]) }));
    const { qc, wrapper } = setup(state(1, [ver(1, "build")]));
    const off = registerCanvasChat("c1", () => ({ surface: "canvas", selectedNodeIds: [], itemIds: [] }) as never);
    expect(startInFrame({ canvasId: "c1", frameId: "f1", text: "a site" })).toBe("sent");
    const h = renderHook(() => useSiteCommands(MAKE), { wrapper });
    const s = renderHook(() => useSite(MAKE), { wrapper });
    expect(s.result.current.busy).toBe(true);
    await act(async () => { expect(await h.result.current.build()).toBeNull(); expect(await h.result.current.exportSite()).toBeNull(); });
    expect(await siteController(qc).start({ canvasId: "c1", frameId: "f1", title: "Site" }, vi.fn())).toBeNull();
    expect(calls.filter((c) => c.method === "POST" && (c.url.includes("/site/") || c.url === "/api/makes"))).toHaveLength(0);
    off();
    __resetAgentStores();

    // Spec build & missing spec refusal
    const spec = { title: "Drop", palette: [], fontItemIds: [], pages: [], mode: "static" };
    const specState = { ...state(1, [ver(1, "build", { source: "spec" })]), spec } as unknown as SiteState;
    const c2 = mockFetch(() => ({ body: { state: state(2, [ver(2, "build")]), version: ver(2, "build") } }));
    qc.setQueryData(siteKey(MAKE), specState);
    await act(async () => void (await h.result.current.build()));
    expect(posts(c2, "/site/build")[0]!.body).toEqual({ source: "spec", spec, expectRev: 1 });
    qc.setQueryData(siteKey(MAKE), { ...specState, spec: null });
    await act(async () => void (await h.result.current.run({ kind: "rebuild" })));
    expect(h.result.current.error).toBe("There is no stored build to repeat. Build from frames instead.");

    // Deduped start & 501 start error
    const hold = deferred<{ body: unknown }>();
    const c3 = mockFetch((c) => (c.url === "/api/makes" ? hold.promise : { body: state(0, []) }));
    const ctl = siteController(qc);
    const link = vi.fn();
    const a = ctl.start({ canvasId: "c1", frameId: "f2", title: "Site" }, link);
    const b = ctl.start({ canvasId: "c1", frameId: "f2", title: "Site" }, link);
    expect([ctl.getStart("c1", "f2").pending, ctl.getStart("c1", "f3").pending]).toEqual([true, false]);
    hold.resolve({ body: { make: { id: MAKE, canvasId: "c1", frameId: "f2", makeType: "site", title: "Site", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } } });
    expect([await a, await b]).toEqual([MAKE, MAKE]);
    expect(c3.filter((c) => c.url === "/api/makes")).toHaveLength(1);
    expect(link).toHaveBeenCalledTimes(1);

    mockFetch(() => ({ status: 501, body: { error: "" } }));
    expect(await ctl.start({ canvasId: "c1", frameId: "f3", title: "Site" }, vi.fn())).toBeNull();
    expect(ctl.getStart("c1", "f3").error).toBe("Starting a site is not available in this build yet (the make service answers 501).");
  });
});
