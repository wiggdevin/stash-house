/**
 * S3a-2a, Step 3: a page-view frame draws its own page of its site (decision 11: one resolver for the frame body,
 * device views, the bar and Interact). A view is presentation only: it draws only while its site's owner frame is on
 * this canvas, and a page that leaves the site shows a named state, never the home page.
 */
import type { FrameNode, MakeType, SiteState } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { resolveFramePage } from "@/maker/site/binding";
import { __resetFrameViews, setFrameBarWidth } from "@/maker/site/frame-view";
import { __resetInteract } from "@/maker/site/interact";
import { liveView } from "@/maker/site/interact-layer";
import { siteKey } from "@/maker/site/useSite";

const MAKE = `m_${"c".repeat(32)}`;
const page = (path: string, title: string) => ({ path, title, file: `${path}.html` });
const THREE = [page("index", "Home"), page("about", "About"), page("programs", "Programs")];
const siteState = (rev: number, pages = THREE): SiteState => ({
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
function frame(id: string, makeType: MakeType, extra: Partial<FrameNode> & { sitePage?: string } = {}): FrameNode {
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
const owner = (extra: Partial<FrameNode> = {}) => frame("f-site", "site", { makeId: MAKE, ...extra });
const view = (path = "programs", extra: Partial<FrameNode> = {}) => frame(`v-${path}`, "site", { makeId: MAKE, left: 1600, sitePage: path, name: path, ...extra });

const noop = () => undefined;
function layer(frames: FrameNode[]) {
  return (
    <FrameLayer
      canvasId="main"
      frames={frames}
      childrenOf={new Map()}
      selected={new Set()}
      zoom={0.5}
      view={{ left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }}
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

function setup(current: () => SiteState | null, { preload = true, google = false } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const s = current();
      return s
        ? new Response(JSON.stringify(s), { status: 200, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ error: "failed" }), { status: 500, headers: { "content-type": "application/json" } });
    }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const s = current();
  if (preload && s) qc.setQueryData(siteKey(MAKE), s);
  const wrap = ({ children }: { children: ReactNode }) => {
    const inner = <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    return google ? <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: "operator" }}>{inner}</AgentCapabilityProvider> : inner;
  };
  return { qc, wrap };
}

const iframes = (id: string) => screen.getByTestId(`maker-frame-clip-${id}`).querySelectorAll("iframe");
const stateOf = (id: string) => screen.queryByTestId(`maker-frame-site-state-${id}`);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  __resetFrameViews();
  __resetInteract();
});

describe("resolveFramePage: one page rule for owners and views", () => {
  const all = [owner(), view()];
  const ownerOf = (id: string) => all.find((f) => f.id === id);

  it("an owner keeps today's rule: its chosen page, else home", () => {
    expect(resolveFramePage(siteState(2), owner(), "main", "about", ownerOf)).toEqual({ page: THREE[1] });
    expect(resolveFramePage(siteState(2), owner(), "main", "gone", ownerOf)).toEqual({ page: THREE[0] });
    expect(resolveFramePage(siteState(2), owner(), "other", "index", ownerOf)).toEqual({ problem: "unavailable" });
  });

  it("a view draws its own sitePage, never the chosen page and never home", () => {
    expect(resolveFramePage(siteState(2), view(), "main", "about", ownerOf)).toEqual({ page: THREE[2] });
    expect(resolveFramePage(siteState(2, [THREE[0]!]), view(), "main", "index", ownerOf)).toEqual({ problem: "page-gone" });
    expect(resolveFramePage(siteState(2, [THREE[0]!, { path: "programs", title: "P", file: "x.html" }]), view(), "main", "index", ownerOf)).toEqual({
      problem: "page-gone",
    });
  });

  it("a view needs its owner: same make, same canvas, a site frame that is not a view", () => {
    const none = () => undefined;
    expect(resolveFramePage(siteState(2), view(), "main", "index", none)).toEqual({ problem: "owner-gone" });
    expect(resolveFramePage(siteState(2), view(), "other", "index", ownerOf)).toEqual({ problem: "owner-gone" });
    expect(resolveFramePage({ ...siteState(2), makeId: `m_${"d".repeat(32)}` }, view(), "main", "index", ownerOf)).toEqual({ problem: "owner-gone" });
    const asView = () => view("about", { id: "f-site" });
    expect(resolveFramePage(siteState(2), view(), "main", "index", asView)).toEqual({ problem: "owner-gone" });
    const otherMake = () => owner({ makeId: `m_${"e".repeat(32)}` });
    expect(resolveFramePage(siteState(2), view(), "main", "index", otherMake)).toEqual({ problem: "owner-gone" });
    const notSite = () => frame("f-site", "ad", { makeId: MAKE });
    expect(resolveFramePage(siteState(2), view(), "main", "index", notSite)).toEqual({ problem: "owner-gone" });
  });
});

describe("a page view frame on the canvas", () => {
  it("draws its own page next to the owner's home page", async () => {
    const { wrap } = setup(() => siteState(2));
    const v = view();
    render(layer([owner(), v]), { wrapper: wrap });
    await waitFor(() => expect(iframes(v.id)).toHaveLength(1));
    expect(iframes(v.id)[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/2/programs.html`);
    expect(iframes("f-site")[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/2/index.html`);
    expect(screen.getByTestId(`maker-frame-site-status-${v.id}`).textContent).toBe("Site preview: Programs, revision 2");
  });

  it("shows 'Page no longer available' when its page leaves the site, and draws again when it comes back", async () => {
    let s = siteState(2, [THREE[0]!, THREE[1]!]);
    const { qc, wrap } = setup(() => s);
    const v = view();
    render(layer([owner(), v]), { wrapper: wrap });
    await waitFor(() => expect(stateOf(v.id)?.getAttribute("data-state")).toBe("page-gone"));
    expect(stateOf(v.id)!.textContent).toBe("Page no longer available");
    expect(iframes(v.id)).toHaveLength(0);
    s = siteState(3);
    act(() => qc.setQueryData(siteKey(MAKE), s));
    await waitFor(() => expect(iframes(v.id)).toHaveLength(1));
    expect(iframes(v.id)[0]!.getAttribute("src")).toBe(`/makes/site/${MAKE}/3/programs.html`);
    expect(stateOf(v.id)).toBeNull();
  });

  it("shows 'Site owner unavailable' when the owner frame is not on the canvas", async () => {
    const { wrap } = setup(() => siteState(2));
    const v = view();
    render(layer([v]), { wrapper: wrap });
    await waitFor(() => expect(stateOf(v.id)?.getAttribute("data-state")).toBe("owner-gone"));
    expect(stateOf(v.id)!.textContent).toBe("Site owner unavailable");
    expect(iframes(v.id)).toHaveLength(0);
  });

  it("shows 'Site owner unavailable' when its make is gone (404), not the owner's 'open the site panel' note", async () => {
    const { wrap } = setup(() => null, { preload: false });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } })));
    const v = view();
    render(layer([owner(), v]), { wrapper: wrap });
    await waitFor(() => expect(stateOf(v.id)?.getAttribute("data-state")).toBe("owner-gone"));
    expect(stateOf(v.id)!.textContent).toBe("Site owner unavailable");
    expect(stateOf("f-site")?.getAttribute("data-state")).toBe("unreadable");
  });

  it("shows no named state while the site state is still loading", async () => {
    const { wrap } = setup(() => siteState(2), { preload: false });
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => undefined)));
    const v = view();
    render(layer([owner(), v]), { wrapper: wrap });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(stateOf(v.id)).toBeNull();
    expect(iframes(v.id)).toHaveLength(0);
  });

  it("Google mode: a view shows the unavailable note and no iframe; the owner keeps its home page", async () => {
    const { wrap } = setup(() => siteState(2), { google: true });
    const v = view();
    render(layer([owner(), v]), { wrapper: wrap });
    await waitFor(() => expect(iframes("f-site")).toHaveLength(1));
    expect(iframes(v.id)).toHaveLength(0);
    expect(stateOf(v.id)?.getAttribute("data-state")).toBe("unavailable");
  });
});

describe("liveView for a page view", () => {
  const base = { canvasId: "main", kids: 0, builtView: false, page: "index", devicesFrame: null, view: undefined, device: "desktop" as const };
  it("gives the view's own target: its frameId, its sitePage, the site's make", () => {
    const all = [owner(), view()];
    const ownerOf = (id: string) => all.find((f) => f.id === id);
    expect(liveView({ ...base, frame: view(), state: siteState(2), ownerOf })).toEqual({
      target: { canvasId: "main", frameId: "v-programs", makeId: MAKE, page: "programs", rev: 2, device: "desktop" },
      file: "programs.html",
      title: "Programs",
    });
  });
  it("gives nothing without its owner, and no device views for a view", () => {
    const all = [owner(), view()];
    const ownerOf = (id: string) => all.find((f) => f.id === id);
    expect(liveView({ ...base, frame: view(), state: siteState(2), ownerOf: () => undefined })).toBeNull();
    expect(liveView({ ...base, frame: view(), state: siteState(2), ownerOf, devicesFrame: "v-programs", device: "phone" })).toBeNull();
  });
});

describe("a view with no build or no make shows a named state and recovers (fix batch W3)", () => {
  it("a view with sitePage and no makeId says the owner is unavailable, then draws once linked", async () => {
    const s = siteState(2);
    const { wrap } = setup(() => s);
    const orphan = view("programs", { makeId: null });
    const { rerender } = render(layer([owner(), orphan]), { wrapper: wrap });
    expect(stateOf(orphan.id)?.getAttribute("data-state")).toBe("owner-gone");
    expect(stateOf(orphan.id)?.textContent).toBe("Site owner unavailable");
    rerender(layer([owner(), view("programs")]));
    await waitFor(() => expect(iframes(orphan.id)).toHaveLength(1));
    expect(stateOf(orphan.id)).toBeNull();
  });

  it("a view of a rev-0 make whose owner is not on the canvas says the owner is unavailable, not unbuilt", async () => {
    const { wrap } = setup(() => siteState(0));
    const v = view();
    render(layer([v]), { wrapper: wrap });
    await waitFor(() => expect(stateOf(v.id)?.getAttribute("data-state")).toBe("owner-gone"));
  });

  it("a view of a rev-0 make says the site is not built yet, then draws after the first build", async () => {
    let s = siteState(0);
    const { qc, wrap } = setup(() => s);
    const v = view();
    render(layer([owner(), v]), { wrapper: wrap });
    await waitFor(() => expect(stateOf(v.id)?.getAttribute("data-state")).toBe("unbuilt"));
    expect(stateOf(v.id)?.textContent).toBe("Site not built yet");
    s = siteState(2);
    act(() => qc.setQueryData(siteKey(MAKE), s));
    await waitFor(() => expect(iframes(v.id)).toHaveLength(1));
    expect(stateOf(v.id)).toBeNull();
  });
});

describe("the label row leaves the bar's width free (fix batch W7)", () => {
  // At 390 px the Contact view's bar (73 px) covered "1440 × 900": a right padding does not clip, overflow:hidden
  // clips at the padding edge, so the text ran under the bar. The label box itself must end before the bar.
  it("narrows the label box by the bar's room instead of padding it", () => {
    const { wrap } = setup(() => siteState(2));
    const v = view("contact", { width: 1440 });
    act(() => setFrameBarWidth(v.id, 73));
    render(layer([owner(), v]), { wrapper: wrap });
    const label = screen.getByTestId(`maker-frame-label-${v.id}`);
    // zoom 0.5: the frame is 720 px on screen; the bar takes 73 + 8.
    expect(label.style.width).toBe(`${720 - 81}px`);
    expect(label.style.paddingRight).toBe("");
  });
});
