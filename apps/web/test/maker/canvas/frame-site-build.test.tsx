import type { FrameNode, MakeType, NativeNode, SiteState, TextNode } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { resolveFramePage } from "@/maker/site/binding";
import { setFrameBarWidth, setFrameBuiltView, setFramePage, __resetFrameViews } from "@/maker/site/frame-view";
import { __resetInteract, postHighlights } from "@/maker/site/interact";
import { liveView } from "@/maker/site/interact-layer";
import { siteKey, useSite } from "@/maker/site/useSite";

const MAKE = `m_${"b".repeat(32)}`;
const page = (path: string, title: string) => ({ path, title, file: `${path}.html` });
const THREE = [page("index", "Home"), page("about", "About"), page("programs", "Programs")];
const siteState = (rev: number, pages = [page("index", "Home"), page("page-1", "About")]): SiteState => ({
  makeId: MAKE, title: "Provenance", canvasId: "main", frameId: "f-site", rev, pages: rev ? pages : [], versions: [], spec: null, lastExport: null,
});
const stamp = { createdBy: "local-user", createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" };
const frame = (id: string, makeType: MakeType, extra: Partial<FrameNode> & { sitePage?: string } = {}): FrameNode => ({
  id, type: "frame", name: `Frame ${id}`, orderIndex: "a0", parentId: null, left: 0, top: 0, width: 1440, height: 900, scaleX: 1, scaleY: 1, angle: 0,
  visible: true, locked: false, makeType, presetId: "custom", background: "#ffffff", makeId: null, page: 0, ...stamp, ...extra,
} as FrameNode);
const text = (id: string, parent: FrameNode, extra: Partial<TextNode> = {}): TextNode => ({
  id, type: "text", name: "Headline", orderIndex: "a1", parentId: parent.id, left: parent.left, top: parent.top, width: 600, height: 120, scaleX: 1, scaleY: 1, angle: 0,
  visible: true, locked: false, text: "Launch day", fontFamily: "Inter Variable", fontItemId: null, fontSize: 48, fontWeight: 500, fontStyle: "normal", lineHeight: 1.2, letterSpacing: 0, color: "#111111", align: "left", ...stamp, ...extra,
} as TextNode);
const owner = (extra: Partial<FrameNode> = {}) => frame("f-site", "site", { makeId: MAKE, ...extra });
const viewFrame = (path = "programs", extra: Partial<FrameNode> = {}) => frame(`v-${path}`, "site", { makeId: MAKE, left: 1600, sitePage: path, name: path, ...extra });
const noop = () => undefined;
const layer = (frames: FrameNode[], childrenOf = new Map<string, NativeNode[]>(), selected: ReadonlySet<string> = new Set(), { canvasId = "main", view = { left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 } } = {}) => (
  <FrameLayer canvasId={canvasId} frames={frames} childrenOf={childrenOf} selected={selected} zoom={0.5} view={view} editingId={null} dropTargetId={null} guides={[]} onNodeDown={noop} onResizeDown={noop} onEditText={noop} onCommitText={noop} onCancelEdit={noop} />
);
const iframes = (id: string) => screen.getByTestId(`maker-frame-clip-${id}`).querySelectorAll("iframe");
const stateOf = (id: string) => screen.queryByTestId(`maker-frame-site-state-${id}`);
const googleWrap = (children: ReactNode) => <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: "operator" }}>{children}</AgentCapabilityProvider>;

function setup(current: () => SiteState | number | null, { preload = true, google = false } = {}) {
  const gets: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    gets.push(String(url));
    const s = current();
    return s && typeof s === "object"
      ? new Response(JSON.stringify(s), { status: 200, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ error: "failed" }), { status: s ?? 404, headers: { "content-type": "application/json" } });
  }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const s = current();
  if (preload && s && typeof s === "object") qc.setQueryData(siteKey(MAKE), s);
  const wrap = ({ children }: { children: ReactNode }) => (google ? googleWrap(<QueryClientProvider client={qc}>{children}</QueryClientProvider>) : <QueryClientProvider client={qc}>{children}</QueryClientProvider>);
  return { qc, gets, wrap, refetch: () => act(async () => { await qc.refetchQueries({ queryKey: siteKey(MAKE) }); }) };
}

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); __resetFrameViews(); __resetInteract(); });

describe("FrameSiteBuild & page views", () => {
  it("draws passive sandboxed iframe, updates rev in place, handles states/mismatches, and keeps source layers", async () => {
    const f = owner(), ui = setup(() => siteState(2));
    render(layer([f], new Map(), new Set([f.id])), { wrapper: ui.wrap });
    await waitFor(() => expect(iframes(f.id)).toHaveLength(1));
    const frameEl = screen.getByTestId(`maker-frame-${f.id}`), el = iframes(f.id)[0]!;
    expect([el.getAttribute("src"), el.getAttribute("sandbox"), el.getAttribute("referrerpolicy"), el.getAttribute("tabindex"), el.style.pointerEvents, el.hasAttribute("inert"), el.getAttribute("aria-hidden"), screen.getByTestId(`maker-frame-site-status-${f.id}`).textContent, screen.queryByTestId(`maker-frame-empty-${f.id}`)])
      .toEqual([`/makes/site/${MAKE}/2/index.html`, "allow-scripts", "no-referrer", "-1", "none", true, "true", "Site preview: Home, revision 2", null]);
    act(() => ui.qc.setQueryData(siteKey(MAKE), siteState(3)));
    await waitFor(() => expect(iframes(f.id)[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/3/index.html`));
    expect(screen.getByTestId(`maker-frame-${f.id}`)).toBe(frameEl);
    cleanup();

    // No make / rev 0 / unreadable / missing index / mismatched frame/canvas/make/file.
    const nomake = frame("f-nomake", "site", { left: 3000 }), ui0 = setup(() => siteState(0));
    render(layer([f, nomake], new Map(), new Set([f.id, nomake.id])), { wrapper: ui0.wrap });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    for (const fr of [f, nomake]) expect([iframes(fr.id).length, screen.queryByTestId(`maker-frame-empty-${fr.id}`), stateOf(fr.id)]).toEqual([0, null, null]);
    cleanup();

    const uiNull = setup(() => null, { preload: false });
    render(layer([f]), { wrapper: uiNull.wrap });
    await waitFor(() => expect(stateOf(f.id)?.dataset.state).toBe("unreadable"));
    cleanup();

    for (const [fr, state, canvasId] of [
      [f, siteState(3, [page("about", "About")]), "main"],
      [frame("f-other", "site", { makeId: MAKE }), siteState(2), "main"],
      [f, siteState(2), "other"],
      [f, { ...siteState(2), makeId: `m_${"e".repeat(32)}` }, "main"],
      [f, siteState(2, [{ path: "index", title: "Home", file: "home.html" }]), "main"],
    ] as [FrameNode, SiteState, string][]) {
      render(layer([fr], new Map(), new Set(), { canvasId }), { wrapper: setup(() => state).wrap });
      await waitFor(() => expect(stateOf(fr.id)?.dataset.state).toBe("unavailable"));
      expect(iframes(fr.id)).toHaveLength(0);
      cleanup();
    }

    // Source layers (visible + hidden) keep layers and show source mark.
    const src = frame("f-src", "site", { makeId: MAKE }), t = text("t-1", src), uiS = setup(() => siteState(0));
    render(layer([src], new Map([[src.id, [t]]]), new Set([src.id])), { wrapper: uiS.wrap });
    expect(screen.queryByTestId(`maker-frame-source-mark-${src.id}`)).toBeNull();
    act(() => uiS.qc.setQueryData(siteKey(MAKE), siteState(2)));
    await waitFor(() => expect(screen.getByTestId(`maker-frame-source-mark-${src.id}`).textContent).toBe("Build ready, source view"));
    expect([iframes(src.id).length, screen.getByTestId(`maker-node-${t.id}`).textContent]).toEqual([0, "Launch day"]);
    cleanup();

    render(layer([src], new Map([[src.id, [text("t-h", src, { visible: false })]]])), { wrapper: setup(() => siteState(2)).wrap });
    await waitFor(() => expect(screen.getByTestId(`maker-frame-source-mark-${src.id}`)).toBeTruthy());
    expect(iframes(src.id)).toHaveLength(0);
  });

  it("handles transient 503 stale mark vs definitive 404/403 drop on both build and source mark", async () => {
    const f = owner();
    let answer: SiteState | number = siteState(2);
    const ui = setup(() => answer);
    const v = render(layer([f], new Map(), new Set([f.id])), { wrapper: ui.wrap });
    await waitFor(() => expect(iframes(f.id)).toHaveLength(1));
    answer = 503; await ui.refetch();
    await waitFor(() => expect(screen.getByTestId(`maker-frame-site-stale-${f.id}`).textContent).toBe("Preview may be out of date"));
    expect(iframes(f.id)[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/2/index.html`);
    answer = 404; await ui.refetch();
    await waitFor(() => expect(stateOf(f.id)?.dataset.state).toBe("unreadable"));
    expect(iframes(f.id)).toHaveLength(0);
    answer = 503; await ui.refetch();
    await waitFor(() => expect(ui.qc.getQueryState(siteKey(MAKE))?.error).toMatchObject({ status: 503 }));
    v.rerender(layer([])); v.rerender(layer([f]));
    expect([stateOf(f.id)?.dataset.state, iframes(f.id).length]).toEqual(["unreadable", 0]);
    answer = siteState(3); await ui.refetch();
    await waitFor(() => expect(iframes(f.id)[0]?.getAttribute("src")).toContain("/3/index.html"));
    expect(screen.queryByTestId(`maker-frame-site-stale-${f.id}`)).toBeNull();
    cleanup();

    let srcAns: SiteState | number = siteState(2);
    const src = frame("f-src", "site", { makeId: MAKE }), uiS = setup(() => srcAns);
    render(layer([src], new Map([[src.id, [text("t-1", src)]]])), { wrapper: uiS.wrap });
    const mark = () => screen.getByTestId(`maker-frame-source-mark-${src.id}`);
    expect(mark().dataset.state).toBe("ready");
    srcAns = 503; await uiS.refetch();
    await waitFor(() => expect(mark().dataset.state).toBe("stale"));
    srcAns = 403; await uiS.refetch();
    await waitFor(() => expect(mark().dataset.state).toBe("unreadable"));
  }, 15_000);

  it("culls hidden/offscreen queries, shares one 10s poll, respects bar width, Built-view inert, and Google mode", async () => {
    const ui0 = setup(() => siteState(2), { preload: false });
    render(layer([owner({ visible: false }), frame("f-away", "site", { makeId: MAKE, left: 50_000 })], new Map(), new Set(), { view: { left: -2000, top: -2000, right: 2000, bottom: 2000 } }), { wrapper: ui0.wrap });
    await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect([iframes("f-site").length, screen.queryByTestId("maker-frame-f-away"), ui0.gets.filter((u) => !u.startsWith("/api/generate/options?canvas="))]).toEqual([0, null, []]);
    cleanup();

    // Non-site frames render without QueryClientProvider; label narrows/hides for bar width.
    const ad = frame("f-ad", "ad", { width: 1080, height: 1080 }), adEmpty = frame("f-ad-empty", "ad", { left: 2000, width: 1080, height: 1080 }), small = frame("f-small", "site", { left: 4000, width: 100, height: 60 });
    act(() => (setFrameBarWidth(ad.id, 0), setFrameBarWidth(small.id, 73)));
    const plain = render(layer([ad, adEmpty, small], new Map([[ad.id, [text("t-ad", ad)]]]), new Set([ad.id, adEmpty.id])));
    expect([plain.container.querySelectorAll("[data-make-type]").length, plain.container.querySelectorAll("iframe").length, screen.getByTestId("maker-frame-empty-f-ad-empty").textContent, screen.getByTestId("maker-frame-label-f-small").style.visibility]).toEqual([3, 0, "Drop references here", "hidden"]);
    cleanup();

    // Built view marks source layers inert; rev 0 keeps them reachable.
    const f = owner(), t = text("t-cov", f);
    render(layer([f], new Map([[f.id, [t]]]), new Set([f.id])), { wrapper: setup(() => siteState(1)).wrap });
    act(() => setFrameBuiltView(f.id, true));
    await waitFor(() => expect(screen.getByTestId(`maker-frame-built-${f.id}`)).toBeTruthy());
    expect(screen.getByTestId(`maker-node-${t.id}`).hasAttribute("inert")).toBe(true);
    act(() => setFrameBuiltView(f.id, false));
    expect(screen.getByTestId(`maker-node-${t.id}`).hasAttribute("inert")).toBe(false);
    cleanup();

    // Google mode: passive home iframe, no postMessage, keeps drop hint on empty site frame.
    setFramePage(f.id, "page-1");
    const post = vi.fn(), win = vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue({ postMessage: post, focus: vi.fn() } as unknown as Window);
    render(layer([f], new Map(), new Set([f.id])), { wrapper: setup(() => siteState(2), { google: true }).wrap });
    await waitFor(() => expect(iframes(f.id)).toHaveLength(1));
    const el = iframes(f.id)[0]!;
    expect([el.getAttribute("src"), el.hasAttribute("inert"), el.hasAttribute("data-interact")]).toEqual([`/makes/site/${MAKE}/2/index.html`, true, false]);
    act(() => void el.dispatchEvent(new Event("load")));
    postHighlights({ makeId: MAKE, page: "index", rev: 2, stashId: "s1" });
    expect(post).not.toHaveBeenCalled();
    win.mockRestore();
    __resetFrameViews();
    __resetInteract();
    cleanup();

    render(googleWrap(layer([frame("f-g", "site")], new Map(), new Set(["f-g"]))));
    expect(screen.getByTestId("maker-frame-empty-f-g")).toBeTruthy();
    cleanup();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    let rev = 1;
    const ui = setup(() => siteState(rev));
    renderHook(() => useSite(MAKE), { wrapper: ui.wrap });
    await act(() => vi.advanceTimersByTimeAsync(3_300));
    render(layer([owner()]), { wrapper: ui.wrap });
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(iframes("f-site")[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/1/index.html`);
    rev = 2;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(iframes("f-site")[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/2/index.html`);
    const before = ui.gets.length;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(ui.gets.length - before).toBe(6);
  });

  it("resolves and renders page view frames across live, page-gone, owner-gone, unbuilt, 404, and Google mode", async () => {
    const all = [owner(), viewFrame()], ownerOf = (id: string) => all.find((f) => f.id === id), s = siteState(2, THREE);
    expect([
      resolveFramePage(s, owner(), "main", "about", ownerOf), resolveFramePage(s, owner(), "main", "gone", ownerOf),
      resolveFramePage(s, viewFrame(), "main", "about", ownerOf), resolveFramePage(siteState(2, [THREE[0]!]), viewFrame(), "main", "index", ownerOf),
      resolveFramePage(s, viewFrame(), "main", "index", () => undefined), resolveFramePage(s, viewFrame(), "other", "index", ownerOf),
      resolveFramePage(s, viewFrame(), "main", "index", () => viewFrame("about", { id: "f-site" })),
    ]).toEqual([{ page: THREE[1] }, { page: THREE[0] }, { page: THREE[2] }, { problem: "page-gone" }, { problem: "owner-gone" }, { problem: "owner-gone" }, { problem: "owner-gone" }]);
    const base = { canvasId: "main", kids: 0, builtView: false, page: "index", devicesFrame: null, view: undefined, device: "desktop" as const };
    expect([liveView({ ...base, frame: viewFrame(), state: s, ownerOf }), liveView({ ...base, frame: viewFrame(), state: s, ownerOf: () => undefined }), liveView({ ...base, frame: viewFrame(), state: s, ownerOf, devicesFrame: "v-programs", device: "phone" })])
      .toEqual([expect.objectContaining({ file: "programs.html", title: "Programs" }), null, null]);

    let cur = siteState(2, [THREE[0]!, THREE[1]!]);
    const ui = setup(() => cur), v = viewFrame();
    render(layer([owner(), v]), { wrapper: ui.wrap });
    await waitFor(() => expect(stateOf(v.id)?.dataset.state).toBe("page-gone"));
    cur = siteState(3, THREE);
    act(() => ui.qc.setQueryData(siteKey(MAKE), cur));
    await waitFor(() => expect(iframes(v.id)[0]?.getAttribute("src")).toBe(`/makes/site/${MAKE}/3/programs.html`));
    cleanup();

    const orphan = viewFrame("programs", { makeId: null }), r = render(layer([owner(), orphan]), { wrapper: setup(() => s).wrap });
    expect(stateOf(orphan.id)?.dataset.state).toBe("owner-gone");
    r.rerender(layer([owner(), v]));
    await waitFor(() => expect(iframes(v.id)).toHaveLength(1));
    cleanup();

    const ui0 = setup(() => siteState(0));
    render(layer([owner(), v]), { wrapper: ui0.wrap });
    await waitFor(() => expect(stateOf(v.id)?.dataset.state).toBe("unbuilt"));
    act(() => ui0.qc.setQueryData(siteKey(MAKE), s));
    await waitFor(() => expect(iframes(v.id)).toHaveLength(1));
    cleanup();

    render(layer([owner(), v]), { wrapper: setup(() => 404, { preload: false }).wrap });
    await waitFor(() => expect([stateOf(v.id)?.dataset.state, stateOf("f-site")?.dataset.state]).toEqual(["owner-gone", "unreadable"]));
    cleanup();

    render(layer([owner(), v]), { wrapper: setup(() => s, { google: true }).wrap });
    await waitFor(() => expect([iframes("f-site").length, iframes(v.id).length, stateOf(v.id)?.dataset.state]).toEqual([1, 0, "unavailable"]));
  });
});
