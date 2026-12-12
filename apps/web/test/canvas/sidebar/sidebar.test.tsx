/**
 * W2-4a D2: the canvas sidebar in the host. Three tabs; a layer row selects and frames its node; a thread click opens
 * it in the dock; Assets is the tray body and a tile drag starts; hide, show, pin, Cmd/Ctrl+\ and persistence.
 * No API server: fetch is stubbed; chat runs on a stubbed agent API (no real turn).
 */
import { addText, createSection, createCanvasDoc, createFrame, LOCAL, ops, setParent } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { moreTool } from "../more-tool";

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

  it("groups by section and frame, reveals the selected child and reuses the canvas highlight", () => {
    const doc = createCanvasDoc();
    const section = createSection(doc, { name: "Print", left: 0, top: 0 }, LOCAL);
    const frame = createFrame(doc, { name: "Summer", makeType: "ad", presetId: "ad-square", x: 0, y: 0, parentId: section }, LOCAL);
    const text = addText(doc, { frameId: frame, text: "Tickets", x: 300, y: 300, width: 180, height: 60 }, LOCAL);
    const card = ops.placeItem(doc, { itemId: "item-a", itemKind: "image", x: 950, y: 0, cache: { title: "Blue chair" } }, LOCAL);
    localStorage.setItem(SIDEBAR_KEY, JSON.stringify({ open: true, tab: "layers", pinned: true }));
    renderHost(doc);
    const row = (id: string) => screen.getByTestId(`canvas-layer-row-${id}`);
    expect(row(section).textContent).toContain("Section · 1");
    expect(row(frame).textContent).toContain("Ad · 1");
    fireEvent.pointerOver(row(frame));
    expect(screen.getByTestId(`canvas-highlight-${frame}`)).toBeTruthy();
    fireEvent.pointerLeave(screen.getByTestId("canvas-layers"));
    expect(screen.queryByTestId(`canvas-highlight-${frame}`)).toBeNull();
    fireEvent.click(screen.getByTestId("canvas-layer-loose"));
    expect(screen.queryByTestId(`canvas-layer-row-${card}`)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Collapse Summer" }));
    expect(screen.queryByTestId(`canvas-layer-row-${text}`)).toBeNull();
    fireEvent.click(row(section));
    expect(screen.queryByTestId(`canvas-layer-row-${frame}`)).toBeNull();
    const scroll = HTMLElement.prototype.scrollIntoView;
    const seen: HTMLElement[] = [];
    try {
      HTMLElement.prototype.scrollIntoView = function () { seen.push(this); };
      fireEvent.pointerDown(screen.getByTestId(`maker-node-${text}`), { button: 0, pointerId: 7 });
      fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 7 });
      expect(row(section).getAttribute("aria-expanded")).toBe("true");
      expect(row(text).getAttribute("aria-current")).toBe("true");
      expect(seen).toContain(row(text));
      expect(screen.getByTestId("canvas-layer-loose").getAttribute("aria-expanded")).toBe("false");
    } finally {
      HTMLElement.prototype.scrollIntoView = scroll;
    }
  });

  it("reveals a peer-reparented selection but respects manual folds for unchanged ancestry", () => {
    const doc = createCanvasDoc();
    const section = createSection(doc, { name: "Print", left: 0, top: 0 }, LOCAL);
    const frame = (name: string, parentId?: string) => createFrame(doc, { name, parentId, makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    const from = frame("Summer");
    const to = frame("Winter", section);
    const text = addText(doc, { frameId: from, text: "Tickets", width: 150, height: 40 }, LOCAL);
    addText(doc, { frameId: to, text: "Other", width: 150, height: 40 }, LOCAL);
    localStorage.setItem(SIDEBAR_KEY, JSON.stringify({ open: true, tab: "layers", pinned: true }));
    renderHost(doc);
    const row = (id: string) => screen.queryByTestId(`canvas-layer-row-${id}`);
    fireEvent.click(row(text)!);
    expect(row(text)?.getAttribute("aria-current")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Collapse Winter" }));
    fireEvent.click(row(section)!);
    act(() => { setParent(doc, [text], to, "server"); });
    expect(row(text)?.getAttribute("aria-current")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Collapse Winter" }));
    act(() => { addText(doc, { frameId: from, text: "Unrelated", width: 150, height: 40 }, "server"); });
    expect(row(text)).toBeNull();
    act(() => { setParent(doc, [to], null, "server"); });
    expect(row(text)?.getAttribute("aria-current")).toBe("true");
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
    const tool = moreTool("canvas-tool-tray");
    expect(tool.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(tool);
    const bar = await screen.findByTestId("canvas-sidebar");
    expect(bar.dataset.tab).toBe("assets");
    expect(within(bar).getByTestId("canvas-tray")).toBeTruthy();
    expect(moreTool("canvas-tool-tray").getAttribute("aria-checked")).toBe("true");
    const tile = await screen.findByTestId(`canvas-tray-item-${image.id}`);
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 7, pointerType: "mouse" });
    fireEvent.pointerMove(window, { clientX: 800, clientY: 500, pointerId: 7 });
    expect(screen.getByTestId("canvas-drag-ghost")).toBeTruthy();
    fireEvent.pointerUp(window, { clientX: 800, clientY: 500, pointerId: 7 });
    await waitFor(() => expect(ops.listItemNodes(doc).map((n) => n.itemId)).toEqual([image.id]));
    // From another tab the tool switches to Assets; on Assets it hides the sidebar.
    fireEvent.click(screen.getByTestId("canvas-sidebar-tab-layers"));
    fireEvent.click(moreTool("canvas-tool-tray"));
    expect(screen.getByTestId("canvas-sidebar").dataset.tab).toBe("assets");
    fireEvent.click(moreTool("canvas-tool-tray"));
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
  });

  it("Cmd/Ctrl+\\ toggles it, but not while typing; the panel opens right of the left rail", async () => {
    renderHost();
    const mac = /Mac/.test(navigator.platform);
    const combo = mac ? { metaKey: true } : { ctrlKey: true };
    // The tools moved from a bottom capsule to the left rail (2026-12-11): the panel now starts right of the rail.
    expect(screen.getByTestId("canvas-rail").contains(screen.getByTestId("canvas-toolbar"))).toBe(true);
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ...combo });
    const opened = await screen.findByTestId("canvas-sidebar");
    expect(opened.style.left).toBe("64px");
    const search = document.createElement("input");
    document.body.appendChild(search);
    fireEvent.keyDown(search, { key: "\\", code: "Backslash", ...combo });
    expect(screen.getByTestId("canvas-sidebar")).toBeTruthy();
    search.remove();
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ...combo });
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
    expect(screen.getByTestId("canvas-sidebar-toggle").getAttribute("aria-expanded")).toBe("false");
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
    // The sheet covers the screen, rail included: it has no left offset.
    expect(bar.style.left).toBe("");
    // As the inspector's sheet: the host marks a sheet open, which hides the agent layer (the dock follows it).
    expect(screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")).toBe(true);
    // The sheet covers the canvas: a layer pick closes it so the picked node shows.
    fireEvent.click(screen.getByTestId(`canvas-layer-row-${card}`));
    await waitFor(() => expect(screen.queryByTestId("canvas-sidebar")).toBeNull());
    expect(screen.getByTestId(`canvas-node-${card}`).dataset.selected).toBe("true");
    expect(screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")).toBe(false);
  });
});
