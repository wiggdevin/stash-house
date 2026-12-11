/**
 * W2-4a D2: the canvas sidebar in the host. Three tabs; a layer row selects and frames its node; a thread click opens
 * it in the dock; Assets is the tray body and a tile drag starts; hide, show, pin, Cmd/Ctrl+\ and persistence.
 * No API server: fetch is stubbed; chat runs on a stubbed agent API (no real turn).
 */
import { addText, createCanvasDoc, createFrame, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  openThread: vi.fn(async () => "opened" as const),
  refreshThreads: vi.fn(async () => {}),
  ensureThreads: vi.fn(async () => {}),
  resetSession: vi.fn(),
}));
vi.mock("@/agent-ui/store", async (orig) => {
  const real = await orig<typeof import("@/agent-ui/store")>();
  const threads = [{ id: `c_${"a".repeat(32)}`, scope: "canvas:test", title: "Poster ideas", createdAt: "2026-12-10T10:00:00Z", updatedAt: "2026-12-10T10:00:00Z" }];
  return {
    ...real,
    openThread: store.openThread,
    refreshThreads: store.refreshThreads,
    ensureThreads: store.ensureThreads,
    resetSession: store.resetSession,
    useChatSession: (scope: Parameters<typeof real.useChatSession>[0]) => ({ ...real.useChatSession(scope), threads }),
  };
});

const { CanvasHost } = await import("@/canvas/CanvasHost");
const { AgentCapabilityProvider } = await import("@/agent-ui/capabilities");
const { summaryFromItem } = await import("@/canvas/summary");
/** Inlined (not imported) so this file runs on the base code and each test fails there on its own. */
const SIDEBAR_KEY = "stash.canvas.sidebar";

const SIZE = { width: 1200, height: 800 };
const image = summaryFromItem(FIXTURES.image);

function renderHost(doc = createCanvasDoc(), extra: Partial<Parameters<typeof CanvasHost>[0]> = {}, chat = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (n: ReactNode) => (chat ? <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: null }}>{n}</AgentCapabilityProvider> : n);
  const utils = render(
    <QueryClientProvider client={client}>
      {wrap(<CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 600, y: 400, zoom: 1 }} {...extra} />)}
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return { ...utils, doc };
}

const toolbarLeft = () => parseFloat(screen.getByTestId("canvas-toolbar").style.left);

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      String(url).startsWith("/api/items?")
        ? Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } })
        : // A placement reads the item first (canvas audit B02).
          String(url) === `/api/items/${image.id}`
          ? Response.json({ item: FIXTURES.image })
          : new Response("{}", { status: 404 }),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  delete window.stash;
});

describe("canvas sidebar (W2-4a)", () => {
  it("is hidden by default; the toggle opens it with three tabs in a tablist, and close returns focus to the toggle", async () => {
    renderHost();
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
    const toggle = screen.getByTestId("canvas-sidebar-toggle");
    toggle.focus();
    fireEvent.click(toggle);
    const bar = await screen.findByTestId("canvas-sidebar");
    const tabs = within(within(bar).getByRole("tablist")).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Layers", "Chats", "Assets"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    // Opening it by hand moves focus to its selected tab (the toggle chip unmounts).
    await waitFor(() => expect(document.activeElement).toBe(tabs[0]));
    // Arrow keys move between tabs.
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(screen.getByTestId("canvas-sidebar-tab-chats").getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByTestId("canvas-sidebar-close"));
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("canvas-sidebar-toggle")));
  });

  it("lists frames with their layers and loose cards; a row click selects that node and brings it into view", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 3000, y: 3000, name: "Spring ad" }, LOCAL);
    const text = addText(doc, { frameId: frame, text: "Big   sale\ntoday", x: 10, y: 10, width: 200, height: 60 }, LOCAL);
    const card = ops.placeItem(doc, { itemId: "item-a", itemKind: "image", x: -4000, y: 0, cache: { title: "Blue chair", width: 400, height: 500 } }, LOCAL);
    renderHost(doc);
    fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
    const rows = await screen.findAllByRole("button", { name: /^(Frame|Text|Card)/ });
    expect(rows.map((r) => r.getAttribute("data-layer-id"))).toEqual([frame, text, card]);
    expect(screen.getByTestId(`canvas-layer-row-${text}`).textContent).toContain("Big sale today");
    expect(screen.getByTestId(`canvas-layer-row-${card}`).textContent).toContain("Blue chair");
    // The card is far off-screen: a click selects it and the view fits it (its node renders, selected).
    expect(screen.queryByTestId(`canvas-node-${card}`)).toBeNull();
    fireEvent.click(screen.getByTestId(`canvas-layer-row-${card}`));
    await waitFor(() => expect(screen.getByTestId(`canvas-node-${card}`).dataset.selected).toBe("true"));
    expect(screen.getByTestId(`canvas-layer-row-${card}`).getAttribute("aria-current")).toBe("true");
  });

  it("Chats lists the canvas's threads; a click opens that thread in the dock; New chat starts one", async () => {
    renderHost(undefined, {}, true);
    fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
    fireEvent.click(await screen.findByTestId("canvas-sidebar-tab-chats"));
    // One list read per scope, shared with the dock (fix 1, W3): the tab asks only when no list loaded yet.
    expect(store.ensureThreads).toHaveBeenCalledWith({ type: "canvas", canvasId: "test" });
    const row = await screen.findByTestId("agent-conversation");
    expect(row.textContent).toContain("Poster ideas");
    await act(async () => fireEvent.click(row));
    expect(store.openThread).toHaveBeenCalledWith({ type: "canvas", canvasId: "test" }, `c_${"a".repeat(32)}`);
    // The dock opens on it (its panel shows).
    await waitFor(() => expect(document.querySelector('[data-testid="agent-panel"]')).toBeTruthy());
    fireEvent.click(screen.getByTestId("canvas-sidebar-new-chat"));
    expect(store.resetSession).toHaveBeenCalledWith({ type: "canvas", canvasId: "test" });
  });

  it("the toolbar's library tool opens Assets: the tray body, whose tile drag places an item", async () => {
    const { doc } = renderHost();
    const tool = screen.getByTestId("canvas-tool-tray");
    expect(tool.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(tool);
    const bar = await screen.findByTestId("canvas-sidebar");
    expect(bar.dataset.tab).toBe("assets");
    expect(within(bar).getByTestId("canvas-tray")).toBeTruthy();
    expect(screen.getByTestId("canvas-tool-tray").getAttribute("aria-pressed")).toBe("true");
    const tile = await screen.findByTestId(`canvas-tray-item-${image.id}`);
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 7, pointerType: "mouse" });
    fireEvent.pointerMove(window, { clientX: 800, clientY: 500, pointerId: 7 });
    expect(screen.getByTestId("canvas-drag-ghost")).toBeTruthy();
    fireEvent.pointerUp(window, { clientX: 800, clientY: 500, pointerId: 7 });
    await waitFor(() => expect(ops.listItemNodes(doc).map((n) => n.itemId)).toEqual([image.id]));
    // From another tab the tool switches to Assets; on Assets it hides the sidebar.
    fireEvent.click(screen.getByTestId("canvas-sidebar-tab-layers"));
    fireEvent.click(screen.getByTestId("canvas-tool-tray"));
    expect(screen.getByTestId("canvas-sidebar").dataset.tab).toBe("assets");
    fireEvent.click(screen.getByTestId("canvas-tool-tray"));
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
  });

  it("Cmd/Ctrl+\\ toggles it, but not while typing; the toolbar centres in the free area", async () => {
    renderHost();
    const mac = /Mac/.test(navigator.platform);
    const combo = mac ? { metaKey: true } : { ctrlKey: true };
    expect(toolbarLeft()).toBe(600);
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ...combo });
    expect(await screen.findByTestId("canvas-sidebar")).toBeTruthy();
    // Default width 360: the toolbar centres in 360..1200 and scrolls inside it rather than slide under the sidebar.
    await waitFor(() => expect(toolbarLeft()).toBe(780));
    expect(screen.getByTestId("canvas-toolbar").style.maxWidth).toBe("808px");
    const search = document.createElement("input");
    document.body.appendChild(search);
    fireEvent.keyDown(search, { key: "\\", code: "Backslash", ...combo });
    expect(screen.getByTestId("canvas-sidebar")).toBeTruthy();
    search.remove();
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ...combo });
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
    await waitFor(() => expect(toolbarLeft()).toBe(600));
    // Opened from nowhere (focus on the page), Escape closes it and focus lands on the toggle chip, not the page.
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ...combo });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("canvas-sidebar-tab-layers")));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("canvas-sidebar-toggle")));
  });

  it("unpinned it closes on an outside press; pinned it stays; open, tab and pin persist per browser", async () => {
    const first = renderHost();
    fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
    await screen.findByTestId("canvas-sidebar");
    fireEvent.pointerDown(screen.getByTestId("canvas-host"));
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
    fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
    fireEvent.click(screen.getByTestId("canvas-sidebar-tab-chats"));
    fireEvent.click(screen.getByTestId("canvas-sidebar-pin"));
    expect(screen.getByTestId("canvas-sidebar").dataset.pinned).toBe("true");
    fireEvent.pointerDown(screen.getByTestId("canvas-host"));
    expect(screen.getByTestId("canvas-sidebar")).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(SIDEBAR_KEY)!)).toEqual({ open: true, tab: "chats", pinned: true });
    first.unmount();
    renderHost();
    const again = await screen.findByTestId("canvas-sidebar");
    expect([again.dataset.tab, again.dataset.pinned]).toEqual(["chats", "true"]);
    // Restored from storage, it does not take focus.
    expect(again.contains(document.activeElement)).toBe(false);
  });

  it("under 640px it is a full-width sheet with no pin and no left inset; it hides the dock and closes on a pick", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const doc = createCanvasDoc();
    const card = ops.placeItem(doc, { itemId: "item-a", itemKind: "image", x: 0, y: 0, cache: { title: "Blue chair", width: 400, height: 500 } }, LOCAL);
    render(
      <QueryClientProvider client={client}>
        <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 390, height: 800 }} initialViewport={{ x: 195, y: 400, zoom: 1 }} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
    const bar = await screen.findByTestId("canvas-sidebar");
    expect(bar.className).toContain("!w-full");
    expect(screen.queryByTestId("canvas-sidebar-pin")).toBeNull();
    expect(toolbarLeft()).toBe(195);
    // As the inspector's sheet: the host marks a sheet open, which hides the agent layer (the dock follows it).
    expect(screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")).toBe(true);
    // The sheet covers the canvas: a layer pick closes it so the picked node shows.
    fireEvent.click(screen.getByTestId(`canvas-layer-row-${card}`));
    await waitFor(() => expect(screen.queryByTestId("canvas-sidebar")).toBeNull());
    expect(screen.getByTestId(`canvas-node-${card}`).dataset.selected).toBe("true");
    expect(screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")).toBe(false);
  });
});
