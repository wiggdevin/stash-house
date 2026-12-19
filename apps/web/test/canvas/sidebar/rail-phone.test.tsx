/** Phone regressions N-09/10/12 and A-13/20. Synthetic Y.Doc, local fetch, no connection or chat turn. */
import { addLayer, addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, ops, setVisible } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { CanvasHost } from "@/canvas/CanvasHost";

const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const viewport = () => window.stash!.canvas!.viewport();
const settings = () => click("canvas-tool-settings");
const rail = () => screen.getByTestId("canvas-rail");

function mount(doc = createCanvasDoc(), initialViewport?: ReturnType<typeof viewport>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // Deliberately omit viewportSize. This exercises the actual 1280×800 fallback followed by measurement.
  return render(
    <QueryClientProvider client={client}>
      <AgentCapabilityProvider capabilities={{ agent: true, generation: true, authorityKey: null }}>
        <CanvasHost doc={doc} canvasId="test" initialViewport={initialViewport} />
      </AgentCapabilityProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("innerWidth", 390);
  vi.stubGlobal("innerHeight", 844);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const r of document.querySelectorAll("[data-agent-dock-root]")) r.remove();
});

describe("initial canvas and phone rail", () => {
  it.each(["left", "collapsed", "bottom"])("keeps Back and Canvases inset beside the %s rail", (position) => {
    localStorage.setItem("stash.canvas.rail", position);
    mount();
    const group = screen.getByTestId("canvas-navigation");
    const back = within(group).getByRole("link", { name: "Back to library" });
    expect(back.textContent).toBe("Back");
    expect(back.getAttribute("href")).toBe("/");
    back.focus();
    expect(document.activeElement).toBe(back);
    expect(within(group).getByRole("link", { name: "Canvases" }).getAttribute("href")).toBe("/canvas");
    expect(group.style.left).toBe(position === "left" ? "64px" : "12px");
    if (position !== "bottom") expect(group.contains(screen.getByTestId("canvas-rail-toggle"))).toBe(true);
  });

  it.each([
    ["/w/team/boards?sort=recent", true],
    ["/w/team/b/inspiration", true],
    ["/w/team/canvas", true],
    ["/w/other/boards", false],
    ["/w/team/api/boards", false],
    ["https://example.org/w/team/boards", false],
    [null, false],
  ] as const)("only goes back to an in-app workspace entry (%s)", (previous, returns) => {
    const original = location.href;
    history.replaceState({}, "", "/w/team/canvas/test");
    try {
      const goBack = vi.spyOn(history, "back").mockImplementation(() => {});
      const current = { url: location.href, index: previous ? 1 : 0 };
      vi.stubGlobal("navigation", {
        currentEntry: current,
        entries: () => previous ? [{ url: new URL(previous, location.href).href }, current] : [current],
      });
      mount();
      const back = screen.getByRole("link", { name: "Back to library" });
      expect(back.getAttribute("href")).toBe("/w/team");
      expect(screen.getByRole("link", { name: "Canvases" }).getAttribute("href")).toBe("/w/team/canvas");
      // No Next router in jsdom. Observe the click before preventing the browser's fallback navigation.
      let prevented = false;
      document.addEventListener("click", (e) => {
        prevented = e.defaultPrevented;
        e.preventDefault();
      }, { once: true });
      fireEvent.click(back);
      expect(prevented).toBe(returns);
      expect(goBack).toHaveBeenCalledTimes(returns ? 1 : 0);
    } finally {
      history.replaceState({}, "", original);
    }
  });

  it("collapses to a focused toggle without moving the canvas and remembers the choice", () => {
    const first = mount();
    fireEvent.wheel(screen.getByTestId("canvas-world"), { deltaX: 42, deltaY: 32 });
    const before = viewport();
    const button = screen.getByRole("button", { name: "Collapse toolbar" });
    expect(button.getAttribute("aria-controls")).toBe(screen.getByTestId("canvas-toolbar").id);
    button.focus();
    fireEvent.click(button);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(within(rail()).getAllByRole("button")).toEqual([button]);
    expect(screen.queryByRole("toolbar", { name: "Canvas tools" })).toBeNull();
    expect(viewport()).toEqual(before);
    first.unmount();
    mount();
    expect(viewport().x).toBe(195);
    const expand = screen.getByRole("button", { name: "Expand toolbar" });
    fireEvent.click(expand);
    expect(expand.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("canvas-tool-settings")).toBeTruthy();
    expect(localStorage.getItem("stash.canvas.rail")).toBe("left");
    expect(viewport().x).toBe(195);
  });

  it("centres the initial view beside a restored sidebar when the toolbar is hidden", () => {
    vi.stubGlobal("innerWidth", 1440);
    vi.stubGlobal("innerHeight", 900);
    localStorage.setItem("stash.canvas.rail", "collapsed");
    localStorage.setItem("stash.canvas.sidebar", JSON.stringify({ open: true, tab: "layers", pinned: true }));
    localStorage.setItem("stash.tray.width", "400");
    mount();
    expect(rail().style.left).toBe("400px");
    expect(viewport().x).toBe(920);
  });

  it("keeps an open sidebar mounted and returns focus to the tab when the sidebar closes", () => {
    vi.stubGlobal("innerWidth", 1440);
    vi.stubGlobal("innerHeight", 900);
    mount();
    click("canvas-rail-layers");
    const sidebar = screen.getByTestId("canvas-sidebar");
    const toggle = screen.getByRole("button", { name: "Collapse toolbar" });
    fireEvent.pointerDown(toggle);
    fireEvent.click(toggle);
    expect(screen.getByTestId("canvas-sidebar")).toBe(sidebar);
    expect(parseFloat(rail().style.left)).toBeGreaterThan(0);
    click("canvas-sidebar-close");
    expect(document.activeElement).toBe(toggle);
    expect(rail().style.left).toBe("0px");
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ...(/Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }) });
    expect(screen.getByTestId("canvas-sidebar")).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    click("canvas-sidebar-close");
    fireEvent.click(toggle);
    click("canvas-tool-fit");
    expect(viewport().x).toBe(752);
  });

  it.each([["left", 752, 450], ["bottom", 720, 422]] as const)("centres the initial desktop view like Fit for the %s rail", (position, x, y) => {
    vi.stubGlobal("innerWidth", 1440);
    vi.stubGlobal("innerHeight", 900);
    localStorage.setItem("stash.canvas.rail", position);
    mount();
    const first = viewport();
    expect(first).toEqual({ x, y, zoom: 1 });
    click("canvas-tool-fit");
    expect(viewport()).toEqual(first);
  });

  it("leaves room for the tool strip above chat and the Inspector on a landscape phone", () => {
    vi.stubGlobal("innerWidth", 568);
    vi.stubGlobal("innerHeight", 320);
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Study" }, LOCAL);
    mount(doc);
    expect(rail().style.bottom).toBe("76px");
    expect(screen.queryByTestId("canvas-rail-layers")).toBeNull();
    expect(screen.getByTestId("canvas-toolbar-scroll").contains(screen.getByTestId("canvas-tool-more"))).toBe(true);
    click("canvas-sidebar-toggle");
    click(`canvas-layer-row-${id}`);
    click("maker-inspector-open");
    expect(screen.getByTestId("canvas-toolbar").className).toContain("overflow-y-auto");
    const button = screen.getByTestId("canvas-tool-settings");
    settings();
    click("canvas-tool-rail-bottom");
    expect(document.activeElement).toBe(button);
    settings();
    click("canvas-tool-rail-left");
    expect(document.activeElement).toBe(button);
  });

  it("leaves Delete and More visible on a short phone with a selected image and the Inspector", () => {
    vi.stubGlobal("innerHeight", 664);
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Study" }, LOCAL);
    const image = addLayer(doc, { frameId: id, width: 200, height: 200, itemId: "item-a", itemKind: "image", media: { root: "store", path: "test.png" }, mediaKind: "image" }, LOCAL);
    mount(doc);
    click("canvas-rail-layers");
    click(`canvas-layer-row-${image}`);
    click("maker-inspector-open");
    expect(screen.getByTestId("canvas-tool-recipe")).toBeTruthy();
    expect(screen.getByTestId("canvas-tool-delete")).toBeTruthy();
    expect(screen.getByTestId("canvas-tool-more")).toBeTruthy();
    expect(within(rail()).getAllByRole("button").length * 44 + 16 + 9 + 8 + 1).toBeLessThanOrEqual(664 - Math.ceil(664 * 0.46) - 16);
    click("canvas-sidebar-toggle");
    expect(screen.getAllByRole("tab").map(el => el.textContent)).toEqual(["Layers", "Chats", "Assets"]);
  });

  it("anchors the portalled chat above a restored bottom rail on first mount", () => {
    localStorage.setItem("stash.canvas.rail", "bottom");
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, 390, this.dataset.testid === "agent-layer" ? 788 : 844);
    });
    mount();
    const chat = screen.getByTestId("agent-pill").closest("aside")!;
    expect(chat.style.height).toBe("788px");
    expect(screen.queryByTestId("canvas-rail-toggle")).toBeNull();
    expect(screen.getByTestId("canvas-tool-settings")).toBeTruthy();
  });

  it.each(["left", "bottom"])("centres a starter without Fit, %s rail, and keeps manual pan", (position) => {
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: "item-a", itemKind: "image", x: 0, y: 0, width: 320, height: 320, cache: { title: "Study" } }, LOCAL);
    if (position === "bottom") localStorage.setItem("stash.canvas.rail", position);
    mount(doc);
    expect(rail().dataset.position).toBe(position);
    expect(screen.getByTestId(`canvas-node-${id}`)).toBeTruthy();
    const { x, y, zoom } = viewport();
    expect(zoom).toBe(1);
    expect(x - 160).toBeGreaterThan(position === "bottom" ? 0 : 52);
    expect(x + 160).toBeLessThan(390);
    expect(y + 160).toBeLessThan(844 - 76 - (position === "bottom" ? 56 : 0));
    fireEvent.wheel(screen.getByTestId("canvas-world"), { deltaX: 20, deltaY: -40 });
    settings();
    click(position === "left" ? "canvas-tool-rail-bottom" : "canvas-tool-rail-left");
    expect(viewport()).toEqual({ x: x - 20, y: y + 40, zoom });
  });

  it("restores pan and zoom, remembers the gear choice locally and uses the same snap toggle as S", () => {
    const saved = { x: -243, y: 852, zoom: 2.4 };
    const first = mount(createCanvasDoc(), saved);
    expect(viewport()).toEqual(saved);
    settings();
    expect(screen.getByRole("menuitemradio", { name: "Left" }).getAttribute("aria-checked")).toBe("true");
    click("canvas-tool-rail-bottom");
    expect(document.activeElement).toBe(screen.getByTestId("canvas-tool-settings"));
    expect(viewport()).toEqual(saved);
    first.unmount();
    mount();
    expect(rail().dataset.position).toBe("bottom");
    expect(screen.getByTestId("canvas-toolbar").getAttribute("aria-orientation")).toBe("horizontal");
    settings();
    click("canvas-tool-settings-snap");
    expect(localStorage.getItem("stash:canvas-snap")).toBe("off");
    fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "s" });
    settings();
    expect(screen.getByTestId("canvas-tool-settings-snap").getAttribute("aria-checked")).toBe("true");
  });

  it.each(["left", "bottom"])("fits a board above the Inspector with %s rail, inserts, deletes and returns to one chat", (position) => {
    localStorage.setItem("stash.canvas.rail", position);
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Study" }, LOCAL);
    const image = addLayer(doc, { frameId: id, width: 200, height: 200, itemId: "item-a", itemKind: "image", media: { root: "store", path: "test.png" }, mediaKind: "image" }, LOCAL);
    mount(doc);
    click("canvas-rail-layers");
    click(`canvas-layer-row-${image}`);
    click("maker-inspector-open");
    const h = position === "bottom" ? 56 : 0;
    expect(screen.getByTestId("maker-inspector").style.bottom).toBe(`${h + 8}px`);
    expect(screen.getByTestId("agent-layer").style.bottom).toBe(`${h}px`);
    expect(screen.getAllByTestId("maker-frame-settings")).toHaveLength(1);
    expect(screen.getByTestId("canvas-tool-recipe")).toBeTruthy();
    expect(screen.getByTestId("canvas-tool-delete")).toBeTruthy();
    if (h) expect(within(rail()).getAllByRole("button").length * 44 + 16 + 4 + 9 + 8).toBeLessThanOrEqual(390);
    rail().getBoundingClientRect = () => new DOMRect(0, h ? 788 : 0, h ? 390 : 52, h || 439);
    screen.getByTestId("canvas-tool-more").getBoundingClientRect = () => new DOMRect(h ? 280 : 4, h ? 794 : 340, 44, 44);
    click("canvas-tool-more");
    const menu = screen.getByTestId("canvas-more-menu");
    expect(parseFloat(menu.style.left) + 280).toBeLessThan(390);
    expect(parseFloat(menu.style.top) + parseFloat(menu.style.maxHeight)).toBeLessThan(h ? 788 : 439);
    expect(screen.getByTestId("canvas-tool-fit").className).toContain("max-sm:h-11");
    click("canvas-tool-fit");
    const { x, y, zoom } = viewport();
    const frame = getFrame(doc, id)!;
    expect(y + frame.height / 2 * zoom).toBeLessThan(844 - 844 * 0.46 - h - 8);
    expect(x - frame.width / 2 * zoom).toBeGreaterThan(h ? 0 : 52);
    fireEvent.click(within(screen.getByTestId("maker-inspector")).getByRole("button", { name: "Add ellipse" }));
    expect(frameChildren(doc, id)).toHaveLength(2);
    click("canvas-tool-delete");
    expect(frameChildren(doc, id).map((n) => n.id)).toEqual([image]);
    expect(screen.getAllByTestId("agent-pill")).toHaveLength(1);
    expect(screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")).toBe(false);
  });

  it("uses full-size tabs and an opaque hidden label with inset focus on raised and selected rows", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Study" }, LOCAL);
    const text = addText(doc, { frameId: frame, text: "Title", width: 300, height: 60 }, LOCAL);
    setVisible(doc, [text], false, LOCAL);
    mount(doc);
    click("canvas-rail-layers");
    for (const el of screen.getAllByRole("tab")) {
      expect(el.className).toContain("max-sm:min-h-11");
      expect(el.className).toContain("pointer-coarse:min-h-11");
    }
    expect(screen.getByTestId("canvas-sidebar-close").className).toContain("max-sm:size-11");
    const hidden = screen.getByTestId(`canvas-layer-row-${text}`);
    expect(hidden.className).not.toContain("opacity-50");
    expect(hidden.className).toContain("text-gray-400");
    for (const el of [hidden, screen.getByTestId(`canvas-layer-row-${frame}`)]) {
      expect(el.className).toContain("focus-visible:ring-gray-300");
      expect(el.className).toContain("focus-visible:ring-inset");
    }
  });
});
