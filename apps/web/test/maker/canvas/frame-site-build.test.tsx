/**
 * Maker on canvas, slice 1: a site frame with a make, a build (rev >= 1) and no layers draws its latest build inside
 * the frame, as one sandboxed iframe that takes no pointer events. Source frames (with layers), frames with no build
 * and every other make type draw as before. The query is the panel's (siteKey), so a build reaches the frame through
 * the same cache and the same 10 s refetch.
 */
import type { FrameNode, MakeType, NativeNode, SiteState, TextNode } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { setFrameBarWidth, setFrameBuiltView, setFramePage, __resetFrameViews } from "@/maker/site/frame-view";
import { __resetInteract, postHighlights } from "@/maker/site/interact";
import { siteKey, useSite } from "@/maker/site/useSite";

const MAKE = `m_${"b".repeat(32)}`;
const page = (path: string, title: string) => ({ path, title, file: `${path}.html` });
const siteState = (rev: number, pages = [page("index", "Home"), page("page-1", "About")]): SiteState => ({
  makeId: MAKE,
  title: "Provenance",
  canvasId: "main",
  frameId: "f-site",
  rev,
  pages: rev ? pages : [],
  versions: [],
  spec: null,
  lastExport: null,
});

const stamp = { createdBy: "local-user", createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" };
function frame(id: string, makeType: MakeType, extra: Partial<FrameNode> = {}): FrameNode {
  return {
    id,
    type: "frame",
    name: `Frame ${id}`,
    orderIndex: "a0",
    parentId: null,
    left: 0,
    top: 0,
    width: 1440,
    height: 900,
    scaleX: 1,
    scaleY: 1,
    angle: 0,
    visible: true,
    locked: false,
    makeType,
    presetId: "custom",
    background: "#ffffff",
    makeId: null,
    page: 0,
    ...stamp,
    ...extra,
  } as FrameNode;
}
function text(id: string, parent: FrameNode): TextNode {
  return {
    id,
    type: "text",
    name: "Headline",
    orderIndex: "a1",
    parentId: parent.id,
    left: parent.left,
    top: parent.top,
    width: 600,
    height: 120,
    scaleX: 1,
    scaleY: 1,
    angle: 0,
    visible: true,
    locked: false,
    text: "Launch day",
    fontFamily: "Inter Variable",
    fontItemId: null,
    fontSize: 48,
    fontWeight: 500,
    fontStyle: "normal",
    lineHeight: 1.2,
    letterSpacing: 0,
    color: "#111111",
    align: "left",
    ...stamp,
  } as TextNode;
}

const noop = () => undefined;
function layer(
  frames: FrameNode[],
  childrenOf = new Map<string, NativeNode[]>(),
  selected: ReadonlySet<string> = new Set(),
  { canvasId = "main", view = { left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 } }: { canvasId?: string; view?: { left: number; top: number; right: number; bottom: number } } = {},
) {
  return (
    <FrameLayer
      canvasId={canvasId}
      frames={frames}
      childrenOf={childrenOf}
      selected={selected}
      zoom={0.5}
      view={view}
      editingId={null}
      dropTargetId={null}
      guides={[]}
      onNodeDown={noop}
      onResizeDown={noop}
      onEditText={noop}
      onCommitText={noop}
      onCancelEdit={noop}
    />
  );
}

/**
 * A client whose site state for MAKE is fresh, and a fetch that answers `current()` (the 10 s refetch):
 * a state, an HTTP error status, or null for 404. `preload: false` starts with an empty cache.
 */
function setup(current: () => SiteState | number | null, { preload = true } = {}) {
  const gets: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      gets.push(String(url));
      const s = current();
      return s && typeof s === "object"
        ? new Response(JSON.stringify(s), { status: 200, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ error: "failed" }), { status: s ?? 404, headers: { "content-type": "application/json" } });
    }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const s = current();
  if (preload && s && typeof s === "object") qc.setQueryData(siteKey(MAKE), s);
  const wrap = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  return { qc, gets, wrap };
}

const iframes = (id: string) => screen.getByTestId(`maker-frame-clip-${id}`).querySelectorAll("iframe");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a site frame shows its latest build", () => {
  it("a: make, rev >= 1, no layers -> one sandboxed iframe of the index page, no pointer events, no hint", async () => {
    const f = frame("f-site", "site", { makeId: MAKE });
    const { wrap } = setup(() => siteState(2));
    render(layer([f], new Map(), new Set([f.id])), { wrapper: wrap });
    await waitFor(() => expect(iframes(f.id)).toHaveLength(1));
    const el = iframes(f.id)[0]!;
    expect(el.getAttribute("src")).toBe(`/makes/site/${MAKE}/2/index.html`);
    expect(el.getAttribute("sandbox")).toBe("allow-scripts");
    expect(el.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(el.getAttribute("tabindex")).toBe("-1");
    expect(el.style.pointerEvents).toBe("none");
    expect(el.style.width).toBe("1440px");
    expect(el.style.height).toBe("900px");
    expect(el.getAttribute("title")).toContain("Home");
    // Passive: out of the accessibility tree and inert; the frame itself says what it shows.
    expect(el.hasAttribute("inert")).toBe(true);
    expect(el.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByTestId(`maker-frame-site-status-${f.id}`).textContent).toBe("Site preview: Home, revision 2");
    expect(screen.getByTestId(`maker-frame-${f.id}`).contains(screen.getByTestId(`maker-frame-site-status-${f.id}`))).toBe(true);
    // Selected and drawn: the empty hint would show on an empty frame; a frame with a build has none.
    expect(screen.queryByTestId(`maker-frame-empty-${f.id}`)).toBeNull();
  });

  it("b: the cached state moves to a new rev -> the src follows, the frame is not remounted", async () => {
    const f = frame("f-site", "site", { makeId: MAKE });
    const { qc, wrap } = setup(() => siteState(1));
    render(layer([f]), { wrapper: wrap });
    await waitFor(() => expect(iframes(f.id)).toHaveLength(1));
    const frameEl = screen.getByTestId(`maker-frame-${f.id}`);
    expect(iframes(f.id)[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/1/index.html`);
    act(() => qc.setQueryData(siteKey(MAKE), siteState(3)));
    await waitFor(() => expect(iframes(f.id)[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/3/index.html`));
    expect(screen.getByTestId(`maker-frame-${f.id}`)).toBe(frameEl);
    expect(iframes(f.id)).toHaveLength(1);
  });

  it("c: no make, rev 0, unreadable make and missing index page are four different states", async () => {
    const nomake = frame("f-nomake", "site", { left: 3000 });
    const zero = frame("f-site", "site", { makeId: MAKE });
    let ui = setup(() => siteState(0));
    render(layer([zero, nomake], new Map(), new Set([zero.id, nomake.id])), { wrapper: ui.wrap });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    // No make and rev 0: no iframe, no state note, and no drop hint (S2a: the site overlay's start card takes its place).
    for (const f of [zero, nomake]) {
      expect(iframes(f.id)).toHaveLength(0);
      expect(screen.queryByTestId(`maker-frame-empty-${f.id}`)).toBeNull();
      expect(screen.queryByTestId(`maker-frame-site-state-${f.id}`)).toBeNull();
    }
    // The canvas's one read of its open frame jobs (W1-B2 fix batch 1) is not a site query.
    expect(ui.gets.filter((u) => !u.includes(MAKE) && !u.startsWith("/api/generate/options?canvas="))).toEqual([]);
    cleanup();
    // Unreadable: the state fetch fails and nothing is cached.
    ui = setup(() => null);
    ui.qc.removeQueries();
    render(layer([zero], new Map(), new Set([zero.id])), { wrapper: ui.wrap });
    await waitFor(() => expect(screen.getByTestId(`maker-frame-site-state-${zero.id}`).dataset.state).toBe("unreadable"));
    expect(screen.getByTestId(`maker-frame-site-state-${zero.id}`).textContent).toBe("Preview could not load. Open the site panel.");
    expect(iframes(zero.id)).toHaveLength(0);
    expect(screen.queryByTestId(`maker-frame-empty-${zero.id}`)).toBeNull();
    cleanup();
    // Built, but no index page: named unavailable state, never another page.
    ui = setup(() => siteState(3, [page("about", "About"), page("page-1", "More")]));
    render(layer([zero]), { wrapper: ui.wrap });
    await waitFor(() => expect(screen.getByTestId(`maker-frame-site-state-${zero.id}`).dataset.state).toBe("unavailable"));
    expect(screen.getByTestId(`maker-frame-site-state-${zero.id}`).textContent).toBe("Preview not available here. Open the site panel.");
    expect(iframes(zero.id)).toHaveLength(0);
  });

  it("d: a site frame with layers keeps its layers, no iframe, and a source mark once the make is built", async () => {
    const f = frame("f-src", "site", { makeId: MAKE });
    const t = text("t-1", f);
    const { qc, wrap } = setup(() => siteState(0));
    render(layer([f], new Map([[f.id, [t]]]), new Set([f.id])), { wrapper: wrap });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByTestId(`maker-frame-source-mark-${f.id}`)).toBeNull();
    act(() => qc.setQueryData(siteKey(MAKE), siteState(2)));
    await waitFor(() => expect(screen.getByTestId(`maker-frame-source-mark-${f.id}`).textContent).toBe("Build ready, source view"));
    expect(iframes(f.id)).toHaveLength(0);
    expect(screen.getByTestId(`maker-node-${t.id}`).textContent).toBe("Launch day");
    expect(screen.queryByTestId(`maker-frame-empty-${f.id}`)).toBeNull();
  });

  it("d2: one hidden child still makes a source frame: the layer stays, the mark shows, no iframe", async () => {
    const f = frame("f-site", "site", { makeId: MAKE });
    const t = { ...text("t-hidden", f), visible: false } as TextNode;
    const { wrap } = setup(() => siteState(2));
    render(layer([f], new Map([[f.id, [t]]])), { wrapper: wrap });
    await waitFor(() => expect(screen.getByTestId(`maker-frame-source-mark-${f.id}`)).toBeTruthy());
    expect(screen.getByTestId(`maker-node-${t.id}`)).toBeTruthy();
    expect(iframes(f.id)).toHaveLength(0);
  });

  it("e: the index page is chosen by name even when it is not first in state.pages; frame.page is not used", async () => {
    const f = frame("f-site", "site", { makeId: MAKE, page: 1 });
    const { wrap } = setup(() => siteState(4, [page("about", "About"), page("page-1", "More"), page("index", "Home")]));
    render(layer([f]), { wrapper: wrap });
    await waitFor(() => expect(iframes(f.id)).toHaveLength(1));
    expect(iframes(f.id)[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/4/index.html`);
    expect(iframes(f.id)[0]!.getAttribute("title")).toContain("Home");
  });

  it("e2: a childless frame linked to the make that is not the make's own frame shows the unavailable state", async () => {
    const other = frame("f-other", "site", { makeId: MAKE, left: 3000 });
    const { wrap } = setup(() => siteState(2)); // state.frameId is "f-site"
    render(layer([other], new Map(), new Set([other.id])), { wrapper: wrap });
    await waitFor(() => expect(screen.getByTestId(`maker-frame-site-state-${other.id}`).dataset.state).toBe("unavailable"));
    expect(iframes(other.id)).toHaveLength(0);
    expect(screen.queryByTestId(`maker-frame-empty-${other.id}`)).toBeNull();
  });

  it("g: a transient refetch failure keeps the last good build on screen, marked as possibly out of date", async () => {
    const f = frame("f-site", "site", { makeId: MAKE });
    let ok = true;
    const { qc, wrap } = setup(() => (ok ? siteState(2) : 503));
    render(layer([f], new Map(), new Set([f.id])), { wrapper: wrap });
    await waitFor(() => expect(iframes(f.id)).toHaveLength(1));
    ok = false;
    await act(async () => {
      await qc.refetchQueries({ queryKey: siteKey(MAKE) });
    });
    expect(qc.getQueryState(siteKey(MAKE))?.status).toBe("error");
    expect(iframes(f.id)[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/2/index.html`);
    expect(screen.queryByTestId(`maker-frame-empty-${f.id}`)).toBeNull();
    expect(screen.queryByTestId(`maker-frame-site-state-${f.id}`)).toBeNull();
    await waitFor(() => expect(screen.getByTestId(`maker-frame-site-stale-${f.id}`).textContent).toBe("Preview may be out of date"));
    // The next good answer clears the mark.
    ok = true;
    await act(async () => {
      await qc.refetchQueries({ queryKey: siteKey(MAKE) });
    });
    await waitFor(() => expect(screen.queryByTestId(`maker-frame-site-stale-${f.id}`)).toBeNull());
  }, 10_000);

  it("g2: a definitive failure (the make is gone or forbidden) drops the old build for the unreadable state", async () => {
    for (const status of [404, 403]) {
      const f = frame("f-site", "site", { makeId: MAKE });
      let ok = true;
      const { qc, wrap } = setup(() => (ok ? siteState(2) : status));
      render(layer([f], new Map(), new Set([f.id])), { wrapper: wrap });
      await waitFor(() => expect(iframes(f.id)).toHaveLength(1));
      ok = false;
      await act(async () => {
        await qc.refetchQueries({ queryKey: siteKey(MAKE) });
      });
      await waitFor(() => expect(screen.getByTestId(`maker-frame-site-state-${f.id}`).dataset.state).toBe("unreadable"));
      expect(iframes(f.id)).toHaveLength(0);
      expect(screen.queryByTestId(`maker-frame-empty-${f.id}`)).toBeNull();
      expect(screen.queryByTestId(`maker-frame-site-stale-${f.id}`)).toBeNull();
      cleanup();
    }
  });

  it("g3: after a definitive failure a transient failure does not bring the old build back; a good answer does", async () => {
    const f = frame("f-site", "site", { makeId: MAKE });
    let answer: SiteState | number = siteState(2);
    const { qc, wrap } = setup(() => answer);
    const refetch = () =>
      act(async () => {
        await qc.refetchQueries({ queryKey: siteKey(MAKE) });
      });
    const view = render(layer([f], new Map(), new Set([f.id])), { wrapper: wrap });
    await waitFor(() => expect(iframes(f.id)).toHaveLength(1));
    answer = 404;
    await refetch();
    await waitFor(() => expect(screen.getByTestId(`maker-frame-site-state-${f.id}`).dataset.state).toBe("unreadable"));
    answer = 503;
    await refetch();
    await waitFor(() => expect(qc.getQueryState(siteKey(MAKE))?.error).toMatchObject({ status: 503 }));
    expect(iframes(f.id)).toHaveLength(0);
    expect(screen.getByTestId(`maker-frame-site-state-${f.id}`).dataset.state).toBe("unreadable");
    // Culled and mounted again: the decision holds.
    view.rerender(layer([], new Map(), new Set()));
    view.rerender(layer([f], new Map(), new Set([f.id])));
    expect(iframes(f.id)).toHaveLength(0);
    expect(screen.getByTestId(`maker-frame-site-state-${f.id}`).dataset.state).toBe("unreadable");
    await new Promise((r) => setTimeout(r, 5));
    answer = siteState(3);
    await refetch();
    await waitFor(() => expect(iframes(f.id)).toHaveLength(1));
    expect(iframes(f.id)[0]!.getAttribute("src")).toContain("/3/index.html");
  }, 15_000);

  it("d3: the source mark follows the same rule: transient failure -> marked out of date, definitive -> unreadable", async () => {
    const f = frame("f-src", "site", { makeId: MAKE });
    const t = text("t-1", f);
    let answer: SiteState | number = siteState(2);
    const { qc, wrap } = setup(() => answer);
    render(layer([f], new Map([[f.id, [t]]])), { wrapper: wrap });
    const mark = () => screen.getByTestId(`maker-frame-source-mark-${f.id}`);
    expect(mark().dataset.state).toBe("ready");
    answer = 503;
    await act(async () => {
      await qc.refetchQueries({ queryKey: siteKey(MAKE) });
    });
    await waitFor(() => expect(mark().dataset.state).toBe("stale"));
    expect(mark().textContent).toBe("Build ready, source view (may be out of date)");
    answer = 404;
    await act(async () => {
      await qc.refetchQueries({ queryKey: siteKey(MAKE) });
    });
    await waitFor(() => expect(mark().dataset.state).toBe("unreadable"));
    expect(mark().textContent).toBe("Preview could not load");
    expect(screen.getByTestId(`maker-node-${t.id}`).textContent).toBe("Launch day");
    expect(iframes(f.id)).toHaveLength(0);
  }, 10_000);

  it("i: the build is drawn only when make, canvas, frame and the canonical index file all match", async () => {
    const f = frame("f-site", "site", { makeId: MAKE });
    const cases: { name: string; state: SiteState; canvasId?: string }[] = [
      { name: "wrong canvas", state: siteState(2), canvasId: "other" },
      { name: "wrong make id", state: { ...siteState(2), makeId: `m_${"e".repeat(32)}` } },
      { name: "index page with another file", state: siteState(2, [{ path: "index", title: "Home", file: "home.html" }]) },
    ];
    for (const c of cases) {
      const { wrap } = setup(() => c.state);
      render(layer([f], new Map(), new Set(), { canvasId: c.canvasId }), { wrapper: wrap });
      await waitFor(() => expect(screen.getByTestId(`maker-frame-site-state-${f.id}`).dataset.state, c.name).toBe("unavailable"));
      expect(iframes(f.id), c.name).toHaveLength(0);
      cleanup();
    }
  });

  it("h: a hidden frame, or a frame out of view, mounts no iframe and no query", async () => {
    const hidden = frame("f-site", "site", { makeId: MAKE, visible: false });
    const away = frame("f-away", "site", { makeId: MAKE, left: 50_000 });
    const { qc, gets, wrap } = setup(() => siteState(2), { preload: false });
    render(layer([hidden, away], new Map(), new Set(), { view: { left: -2000, top: -2000, right: 2000, bottom: 2000 } }), { wrapper: wrap });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(iframes(hidden.id)).toHaveLength(0);
    expect(screen.queryByTestId(`maker-frame-${away.id}`)).toBeNull();
    expect(gets.filter((u) => !u.startsWith("/api/generate/options?canvas="))).toEqual([]);
    expect(qc.getQueryCache().find({ queryKey: siteKey(MAKE) })).toBeUndefined();
  });

  it("rule 7: a build made outside the page reaches the frame on the panel's 10 s refetch, with one poll for panel and frame", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    let rev = 1;
    const f = frame("f-site", "site", { makeId: MAKE });
    const { gets, wrap } = setup(() => siteState(rev));
    renderHook(() => useSite(MAKE), { wrapper: wrap }); // the open panel
    await act(() => vi.advanceTimersByTimeAsync(3_300));
    render(layer([f]), { wrapper: wrap });
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(iframes(f.id)[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/1/index.html`);
    rev = 2; // the chat agent's build_site wrote rev 2 through the API
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(iframes(f.id)[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/2/index.html`);
    const before = gets.length;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    // One shared poll: 6 refetches in 60 s with the panel and the frame both mounted (one observer alone also gives 6).
    expect(gets.length - before).toBe(6);
  });
});

describe("f: other make types draw the same DOM as before", () => {
  it("ad and brand-kit frames (between them: empty, with a layer, selected and not), a site frame with no make and an unbuilt source frame match the stored structure", async () => {
    const ad = frame("f-ad", "ad", { width: 1080, height: 1080, makeId: `m_${"c".repeat(32)}` });
    const adEmpty = frame("f-ad-empty", "ad", { left: 2000, width: 1080, height: 1080 });
    const kit = frame("f-kit", "brand-kit", { left: 4000, width: 1920, height: 1080, makeId: `m_${"d".repeat(32)}` });
    const kitEmpty = frame("f-kit-empty", "brand-kit", { left: 7000, width: 1920, height: 1080, page: 1 });
    const siteNoMake = frame("f-site-nomake", "site", { left: 10000 });
    const siteSource = frame("f-site-src", "site", { left: 13000, makeId: MAKE });
    const kids = new Map<string, NativeNode[]>([
      [ad.id, [text("t-ad", ad)]],
      [kit.id, [text("t-kit", kit)]],
      [siteSource.id, [text("t-src", siteSource)]],
    ]);
    // The site source frame reads its make's state (for the source mark); the state never arrives here, so no mark.
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>{layer([ad, adEmpty, kit, kitEmpty, siteNoMake, siteSource], kids, new Set([ad.id, adEmpty.id, kitEmpty.id, siteNoMake.id]))}</QueryClientProvider>,
    );
    await expect(container.innerHTML.replace(/></g, ">\n<")).toMatchFileSnapshot("./__snapshots__/frame-site-build-other-types.html");
    cleanup();
    // Frames with no site make never query: they draw with no QueryClientProvider at all.
    const plain = render(layer([ad, adEmpty, kit, kitEmpty, siteNoMake], kids));
    expect(plain.container.querySelectorAll("[data-make-type]")).toHaveLength(5);
  });

  it("the label leaves room for the site bar, and hides when the bar leaves it under 24 px (low zoom)", () => {
    const wide = frame("f-wide", "site");
    const small = frame("f-small", "site", { left: 3000, width: 100, height: 60 });
    act(() => (setFrameBarWidth(wide.id, 373), setFrameBarWidth(small.id, 73)));
    render(layer([wide, small], new Map(), new Set([wide.id])));
    // zoom 0.5: the wide label is 720 px, so it ends 373 + 8 short; the small one is 50 px, so the bar covers it: hidden.
    expect(screen.getByTestId("maker-frame-label-f-wide").style.width).toBe("339px");
    expect(screen.getByTestId("maker-frame-label-f-wide").style.visibility).toBe("");
    expect(screen.getByTestId("maker-frame-label-f-small").style.visibility).toBe("hidden");
    act(() => (setFrameBarWidth(wide.id, 0), setFrameBarWidth(small.id, 0)));
    expect(screen.getByTestId("maker-frame-label-f-wide").style.width).toBe("720px");
    expect(screen.getByTestId("maker-frame-label-f-small").style.visibility).toBe("");
  });
  it("W5: in Built view the layers under the drawn build leave the tab order (inert); Source brings them back; the doc is untouched", async () => {
    const f = frame("f-site", "site", { makeId: MAKE });
    const t = text("t-cov", f);
    const kids = new Map([[f.id, [t]]]);
    const { wrap } = setup(() => siteState(1));
    render(layer([f], kids, new Set([f.id])), { wrapper: wrap });
    const node = () => screen.getByTestId(`maker-node-${t.id}`);
    expect(node().hasAttribute("inert")).toBe(false);
    act(() => setFrameBuiltView(f.id, true));
    await waitFor(() => expect(screen.getByTestId(`maker-frame-built-${f.id}`)).toBeTruthy());
    expect(node().hasAttribute("inert")).toBe(true);
    expect(node().textContent).toBe("Launch day");
    expect(kids.get(f.id)).toEqual([t]);
    act(() => setFrameBuiltView(f.id, false));
    expect(node().hasAttribute("inert")).toBe(false);
  });

  it("W5: Built view with no build drawn (rev 0) keeps the layers reachable", async () => {
    const f = frame("f-site", "site", { makeId: MAKE });
    const t = text("t-cov0", f);
    const { wrap } = setup(() => siteState(0));
    render(layer([f], new Map([[f.id, [t]]]), new Set([f.id])), { wrapper: wrap });
    act(() => setFrameBuiltView(f.id, true));
    expect(screen.queryByTestId(`maker-frame-built-${f.id}`)).toBeNull();
    expect(screen.getByTestId(`maker-node-${t.id}`).hasAttribute("inert")).toBe(false);
    act(() => setFrameBuiltView(f.id, false));
  });

  it("Google mode draws the S2a iframe: home page, passive, no view registration and no message to the frame", async () => {
    const f = frame("f-site", "site", { makeId: MAKE });
    const { wrap } = setup(() => siteState(2));
    setFramePage(f.id, "page-1"); // a page chosen in an earlier canvas session counts for nothing here
    const post = vi.fn();
    const win = vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue({ postMessage: post, focus: vi.fn() } as unknown as Window);
    render(
      <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: "operator" }}>{layer([f], new Map(), new Set([f.id]))}</AgentCapabilityProvider>,
      { wrapper: wrap },
    );
    await waitFor(() => expect(iframes(f.id)).toHaveLength(1));
    const el = iframes(f.id)[0]!;
    expect(el.getAttribute("src")).toBe(`/makes/site/${MAKE}/2/index.html`);
    expect(el.getAttribute("sandbox")).toBe("allow-scripts");
    expect(el.getAttribute("tabindex")).toBe("-1");
    expect(el.hasAttribute("inert")).toBe(true);
    expect(el.getAttribute("aria-hidden")).toBe("true");
    expect(el.hasAttribute("data-interact")).toBe(false);
    act(() => void el.dispatchEvent(new Event("load")));
    postHighlights({ makeId: MAKE, page: "index", rev: 2, stashId: "s1" });
    expect(post).not.toHaveBeenCalled();
    win.mockRestore();
    __resetFrameViews();
    __resetInteract();
  });

  it("W13: in Google mode (no site overlay) an empty selected site frame keeps the drop hint", () => {
    const f = frame("f-g", "site");
    render(
      <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: "operator" }}>{layer([f], new Map(), new Set([f.id]))}</AgentCapabilityProvider>,
    );
    expect(screen.getByTestId(`maker-frame-empty-${f.id}`)).toBeTruthy();
    cleanup();
    render(layer([f], new Map(), new Set([f.id])));
    expect(screen.queryByTestId(`maker-frame-empty-${f.id}`)).toBeNull();
  });
});
