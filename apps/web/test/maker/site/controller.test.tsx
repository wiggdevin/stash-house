/** Site action controller (S2a, audit B3): one owner of command state per make, shared by the frame bar and the panel. */
import type { SiteState, SiteVersion } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { siteController, useSiteCommands } from "@/maker/site/controller";
import { __resetFrameStarts, registerCanvasChat, startInFrame } from "@/maker/site/start";
import { siteKey, useSite } from "@/maker/site/useSite";

const MAKE = `m_${"a".repeat(32)}`;
const OTHER = `m_${"b".repeat(32)}`;
const PAGE = { path: "index", title: "Home", file: "index.html" };
const version = (rev: number, kind: SiteVersion["kind"], extra: Partial<SiteVersion> = {}): SiteVersion => ({
  rev,
  kind,
  createdAt: new Date(Date.now() - rev * 60_000).toISOString(),
  note: kind === "build" ? "Built 1 page" : "Edited 1 text",
  pages: [PAGE],
  bytes: 1000,
  fromRev: null,
  warnings: [],
  source: kind === "build" ? "canvas" : null,
  ...extra,
});
const state = (rev: number, versions: SiteVersion[], makeId = MAKE): SiteState => ({ makeId, title: "Drop", canvasId: "c1", frameId: "f1", rev, pages: rev ? [PAGE] : [], versions, spec: null, lastExport: null });

type Call = { url: string; method: string; body: unknown };
/** fetch stub; a handler may return a promise, so a test can hold a request open. */
function mockFetch(handler: (c: Call) => { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = { url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(call);
      const r = await handler(call);
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const posts = (calls: Call[], suffix: string) => calls.filter((c) => c.method === "POST" && c.url.endsWith(suffix));

function setup(seed?: SiteState) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
  if (seed) qc.setQueryData(siteKey(seed.makeId), seed);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  return { qc, wrapper };
}

afterEach(() => {
  cleanup();
  __resetAgentStores();
  __resetFrameStarts();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("site action controller", () => {
  it("sends one build when the bar and the panel press at once", async () => {
    const hold = deferred<{ body: unknown }>();
    const calls = mockFetch((c) => (c.method === "POST" ? hold.promise : { body: state(1, [version(1, "build")]) }));
    const { qc, wrapper } = setup(state(1, [version(1, "build")]));
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    const panel = renderHook(() => useSiteCommands(MAKE), { wrapper });
    let a!: Promise<unknown>;
    let b!: Promise<unknown>;
    act(() => {
      a = bar.result.current.build();
      b = panel.result.current.build();
    });
    expect(bar.result.current.pending).toBe("build-canvas");
    expect(panel.result.current.pending).toBe("build-canvas");
    expect(panel.result.current.busy).toBe(true);
    await act(async () => hold.resolve({ body: { state: state(2, [version(2, "build"), version(1, "build")]), version: version(2, "build") } }));
    await act(async () => void (await Promise.all([a, b])));
    expect(posts(calls, "/site/build")).toHaveLength(1);
    expect(posts(calls, "/site/build")[0]!.body).toEqual({ source: "canvas", expectRev: 1 });
    expect(qc.getQueryData<SiteState>(siteKey(MAKE))!.rev).toBe(2);
    await waitFor(() => expect(bar.result.current.pending).toBeNull());
  });

  it("keeps a running action when the panel unmounts, and a remounted panel sees it end", async () => {
    const hold = deferred<{ body: unknown }>();
    mockFetch((c) => (c.method === "POST" ? hold.promise : { body: state(1, [version(1, "build")]) }));
    const { qc, wrapper } = setup(state(1, [version(1, "build")]));
    const first = renderHook(() => useSiteCommands(MAKE), { wrapper });
    act(() => void first.result.current.exportSite());
    first.unmount();
    const again = renderHook(() => useSiteCommands(MAKE), { wrapper });
    expect(again.result.current.pending).toBe("export");
    await act(async () => hold.resolve({ body: { rev: 1, folder: "/x/export/site-r1", files: ["index.html"], bytes: 10 } }));
    await waitFor(() => expect(again.result.current.pending).toBeNull());
    expect(again.result.current.lastExport?.folder).toBe("/x/export/site-r1");
    expect(siteController(qc).get(OTHER).pending).toBeNull();
  });

  it("shares the rebuild confirmation, which lapses after 5 seconds", async () => {
    vi.useFakeTimers();
    const calls = mockFetch(() => ({ body: state(2, [version(2, "edit"), version(1, "build")]) }));
    const { wrapper } = setup(state(2, [version(2, "edit"), version(1, "build")]));
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    const panel = renderHook(() => useSiteCommands(MAKE), { wrapper });
    let r: unknown;
    await act(async () => void (r = await bar.result.current.build()));
    expect(r).toBe("confirm");
    expect(panel.result.current.confirm).toBe(1);
    expect(posts(calls, "/site/build")).toHaveLength(0);
    act(() => vi.advanceTimersByTime(5_000));
    expect(bar.result.current.confirm).toBe(0);
    await act(async () => void (await panel.result.current.build()));
    act(() => panel.result.current.cancelConfirm());
    expect(bar.result.current.confirm).toBe(0);
    expect(posts(calls, "/site/build")).toHaveLength(0);
  });

  it("says a conflict in the same words on both surfaces, refreshes, then says the refresh worked (review W4)", async () => {
    const hold = deferred<{ body: unknown }>();
    mockFetch((c) => (c.method === "POST" ? { status: 409, body: { error: "The site changed since you loaded it", rev: 3 } } : hold.promise));
    const { qc, wrapper } = setup(state(1, [version(1, "build")]));
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    const panel = renderHook(() => useSiteCommands(MAKE), { wrapper });
    await act(async () => void (await bar.result.current.build()));
    expect(panel.result.current.error).toBe("The site changed. Refreshing its version…");
    expect(bar.result.current.error).toBe(panel.result.current.error);
    await act(async () => hold.resolve({ body: state(3, [version(3, "build")]) }));
    await waitFor(() => expect(panel.result.current.error).toBe("The site changed. The newest version (rev 3) is loaded now; check it, then try again."));
    expect(qc.getQueryData<SiteState>(siteKey(MAKE))!.rev).toBe(3);
    act(() => panel.result.current.clearError());
    expect(bar.result.current.error).toBeNull();
  });

  it("says when the refresh after a conflict failed (review W4)", async () => {
    mockFetch((c) => (c.method === "POST" ? { status: 409, body: { error: "The site changed since you loaded it", rev: 3 } } : { status: 500, body: { error: "the store is down" } }));
    const { wrapper } = setup(state(1, [version(1, "build")]));
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    await act(async () => void (await bar.result.current.build()));
    await waitFor(() => expect(bar.result.current.error).toMatch(/^The site changed, and refreshing it failed: .+\. Reload the page\.$/));
  });

  it("never builds on a second Build press while the confirmation is open, and a yes builds only the rev shown (review B4)", async () => {
    vi.useFakeTimers();
    const edited = state(2, [version(2, "edit"), version(1, "build")]);
    const calls = mockFetch((c) => (c.method === "POST" ? { body: { state: state(3, [version(3, "build"), version(2, "edit"), version(1, "build")]), version: version(3, "build") } } : { body: edited }));
    const { wrapper } = setup(edited);
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    const panel = renderHook(() => useSiteCommands(MAKE), { wrapper });
    // Bar and panel pressed together: both are requests; nothing builds.
    let a: unknown;
    let b: unknown;
    await act(async () => void ((a = await bar.result.current.build()), (b = await panel.result.current.build())));
    expect([a, b]).toEqual(["confirm", "confirm"]);
    expect(posts(calls, "/site/build")).toHaveLength(0);
    // The panel re-rendered as "Replace 1 edit?" and the second press lands on it: still the same gesture, no build.
    await act(async () => void (b = await panel.result.current.press(2)));
    expect(b).toBe("confirm");
    expect(posts(calls, "/site/build")).toHaveLength(0);
    expect(bar.result.current.confirmRev).toBe(2);
    act(() => vi.advanceTimersByTime(500));
    // A yes for a rev the person was not shown builds nothing.
    await act(async () => void (b = await panel.result.current.confirmBuild(1)));
    expect(b).toBeNull();
    expect(posts(calls, "/site/build")).toHaveLength(0);
    await act(async () => void (await panel.result.current.press(2)));
    expect(posts(calls, "/site/build")).toHaveLength(1);
    expect(posts(calls, "/site/build")[0]!.body).toEqual({ source: "canvas", expectRev: 2 });
  });

  it("drops an open confirmation when the rev changes (review B4)", async () => {
    mockFetch(() => ({ body: state(2, [version(2, "edit"), version(1, "build")]) }));
    const { qc, wrapper } = setup(state(2, [version(2, "edit"), version(1, "build")]));
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    await act(async () => void (await bar.result.current.build()));
    expect(bar.result.current.confirm).toBe(1);
    act(() => void qc.setQueryData(siteKey(MAKE), state(3, [version(3, "edit"), version(2, "edit"), version(1, "build")])));
    expect(bar.result.current.confirm).toBe(0);
  });

  it("holds one reservation for builds and exports, and exports the rev shown (review W2)", async () => {
    const hold = deferred<{ body: unknown }>();
    const calls = mockFetch((c) => (c.method === "POST" && c.url.endsWith("/site/build") ? hold.promise : { body: { rev: 1, folder: "/x/export/site-r1", files: ["index.html"], bytes: 10 } }));
    const { wrapper } = setup(state(1, [version(1, "build")]));
    const h = renderHook(() => useSiteCommands(MAKE), { wrapper });
    act(() => void h.result.current.build());
    let r: unknown = "unset";
    await act(async () => void (r = await h.result.current.exportSite()));
    expect(r).toBeNull();
    expect(posts(calls, "/site/export")).toHaveLength(0);
    await act(async () => hold.resolve({ body: { state: state(2, [version(2, "build"), version(1, "build")]), version: version(2, "build") } }));
    await waitFor(() => expect(h.result.current.busy).toBe(false));
    await act(async () => void (await h.result.current.exportSite()));
    expect(posts(calls, "/site/export")).toHaveLength(1);
    expect(posts(calls, "/site/export")[0]!.body).toEqual({ rev: 2 });
  });

  it("drops a make's idle entry when its site leaves the cache, and keeps a running one (review W3)", async () => {
    mockFetch(() => ({ status: 500, body: { error: "The build failed" } }));
    const { qc, wrapper } = setup(state(1, [version(1, "build")]));
    const h = renderHook(() => useSiteCommands(MAKE), { wrapper });
    await act(async () => void (await h.result.current.build()));
    expect(h.result.current.error).toBe("The build failed");
    act(() => qc.removeQueries({ queryKey: siteKey(MAKE) }));
    expect(siteController(qc).get(MAKE).error).toBeNull();

    const hold = deferred<{ body: unknown }>();
    mockFetch(() => hold.promise);
    qc.setQueryData(siteKey(OTHER), state(1, [version(1, "build")], OTHER));
    const o = renderHook(() => useSiteCommands(OTHER), { wrapper });
    act(() => void o.result.current.exportSite());
    act(() => qc.removeQueries({ queryKey: siteKey(OTHER) }));
    expect(siteController(qc).get(OTHER).pending).toBe("export");
  });

  it("shows the newest export, this session's or the stored one (review W3)", async () => {
    const stored = { ...state(3, [version(3, "build")]), lastExport: { rev: 3, folder: "/x/export/site-r3", files: 2, bytes: 20 } };
    mockFetch((c) => (c.method === "POST" ? { body: { rev: 2, folder: "/x/export/site-r2", files: ["index.html"], bytes: 10 } } : { body: stored }));
    const { wrapper } = setup(stored);
    const h = renderHook(() => useSite(MAKE), { wrapper });
    await act(async () => void (await h.result.current.exportSite(2)));
    expect(h.result.current.lastExport?.rev).toBe(3);
  });

  it("takes no build, export or write for a frame whose chat start is running (review B5)", async () => {
    const calls = mockFetch((c) => (c.url.endsWith("/api/agent/chat") ? new Promise<never>(() => {}) : { body: state(1, [version(1, "build")]) }));
    const { qc, wrapper } = setup(state(1, [version(1, "build")]));
    const off = registerCanvasChat("c1", () => ({ surface: "canvas", selectedNodeIds: [], itemIds: [] }) as never);
    expect(startInFrame({ canvasId: "c1", frameId: "f1", text: "a site" })).toBe("sent");
    const h = renderHook(() => useSiteCommands(MAKE), { wrapper });
    const site = renderHook(() => useSite(MAKE), { wrapper });
    expect(site.result.current.busy).toBe(true);
    let r: unknown = "unset";
    await act(async () => void (r = await h.result.current.build()));
    expect(r).toBeNull();
    await act(async () => void (r = await h.result.current.exportSite()));
    expect(r).toBeNull();
    expect(calls.filter((c) => c.method === "POST" && c.url.includes("/site/"))).toHaveLength(0);
    expect(await siteController(qc).start({ canvasId: "c1", frameId: "f1", title: "Site" }, vi.fn())).toBeNull();
    expect(calls.filter((c) => c.url === "/api/makes")).toHaveLength(0);
    off();
  });

  it("repeats a spec build with the stored spec, and refuses when there is none", async () => {
    const spec = { title: "Drop", palette: [], fontItemIds: [], pages: [], mode: "static" };
    const specState = { ...state(1, [version(1, "build", { source: "spec" })]), spec } as unknown as SiteState;
    const calls = mockFetch(() => ({ body: { state: state(2, [version(2, "build")]), version: version(2, "build") } }));
    const { qc, wrapper } = setup(specState);
    const h = renderHook(() => useSiteCommands(MAKE), { wrapper });
    await act(async () => void (await h.result.current.build()));
    expect(posts(calls, "/site/build")[0]!.body).toEqual({ source: "spec", spec, expectRev: 1 });
    qc.setQueryData(siteKey(MAKE), { ...specState, spec: null });
    await act(async () => void (await h.result.current.run({ kind: "rebuild" })));
    expect(h.result.current.error).toBe("There is no stored build to repeat. Build from frames instead.");
  });

  it("exports the site folder, not a PNG", async () => {
    const calls = mockFetch(() => ({ body: { rev: 1, folder: "/x/export/site-r1", files: ["index.html", "styles.css"], bytes: 99 } }));
    const { wrapper } = setup(state(1, [version(1, "build")]));
    const h = renderHook(() => useSiteCommands(MAKE), { wrapper });
    await act(async () => void (await h.result.current.exportSite()));
    expect(posts(calls, "/site/export")).toHaveLength(1);
    expect(calls.some((c) => c.url.includes("png"))).toBe(false);
  });

  it("starts one make for a frame when two places ask at once, and links it once", async () => {
    const hold = deferred<{ body: unknown }>();
    const calls = mockFetch((c) => (c.url === "/api/makes" ? hold.promise : { body: state(0, []) }));
    const { qc } = setup();
    const ctl = siteController(qc);
    const link = vi.fn();
    const a = ctl.start({ canvasId: "c1", frameId: "f1", title: "Site" }, link);
    const b = ctl.start({ canvasId: "c1", frameId: "f1", title: "Site" }, link);
    expect(ctl.getStart("c1", "f1").pending).toBe(true);
    expect(ctl.getStart("c1", "f2").pending).toBe(false);
    hold.resolve({ body: { make: { id: MAKE, canvasId: "c1", frameId: "f1", makeType: "site", title: "Site", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } } });
    expect(await a).toBe(MAKE);
    expect(await b).toBe(MAKE);
    expect(calls.filter((c) => c.url === "/api/makes")).toHaveLength(1);
    expect(link).toHaveBeenCalledTimes(1);
    expect(link).toHaveBeenCalledWith(MAKE);
  });

  it("says why a start failed, in the panel's words", async () => {
    mockFetch(() => ({ status: 501, body: { error: "" } }));
    const { qc } = setup();
    const ctl = siteController(qc);
    expect(await ctl.start({ canvasId: "c1", frameId: "f1", title: "Site" }, vi.fn())).toBeNull();
    expect(ctl.getStart("c1", "f1").error).toBe("Starting a site is not available in this build yet (the make service answers 501).");
  });
});
