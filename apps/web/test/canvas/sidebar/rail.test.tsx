import { addLayer, addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, ops, setVisible } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { __resetAgentStores } from "@/agent-ui/store";
import { CanvasHost } from "@/canvas/CanvasHost";
import { RAIL_WIDTH_NARROW } from "@/canvas/layout";
import { RAIL_BUTTON } from "@/canvas/sidebar/CanvasRail";
import { SIDEBAR_KEY } from "@/canvas/sidebar/state";
import { json, mockFetch } from "../../agent/ui/helpers";
import { moreTool } from "../more-tool";
import { click, dock, installGeometry, phone, PIN, pinDock, rail, removeGeometry, renderHost, resetCase, selectByTestId, setWindow, settle, shortcut, sidebar, storeSidebar } from "./harness";

const OLD_TOOLBAR = [
  "canvas-tool-zoom-out", "canvas-tool-zoom", "canvas-tool-zoom-in", "canvas-tool-fit", "canvas-tool-snap", "canvas-tool-tray",
  "canvas-tool-new-frame", "canvas-tool-add-note", "canvas-tool-add-checklist", "canvas-tool-add-text", "canvas-tool-add-rect",
  "canvas-tool-add-ellipse", "canvas-tool-add-line", "canvas-tool-add-swatch", "canvas-tool-display", "canvas-tool-explode",
  "canvas-tool-detach", "canvas-tool-motion", "canvas-tool-recipe", "canvas-tool-lock",
  "canvas-tool-arrange-front", "canvas-tool-arrange-forward", "canvas-tool-arrange-backward", "canvas-tool-arrange-back", "canvas-tool-delete",
];
const MORE_WIDE = OLD_TOOLBAR.filter((id) => /-(zoom-out|zoom-in|fit|snap|tray|display|explode|detach|motion|lock)$|-arrange-/.test(id));
const NEEDS_SELECTION = MORE_WIDE.slice(MORE_WIDE.indexOf("canvas-tool-tray") + 1);
const MORE_IDLE = MORE_WIDE.filter((id) => !NEEDS_SELECTION.includes(id));
const ADD = OLD_TOOLBAR.filter((id) => id.includes("-add-"));
const RAIL_WIDE = OLD_TOOLBAR.filter((id) => !MORE_WIDE.includes(id) && !ADD.includes(id));

const menu = () => screen.getByTestId("canvas-more-menu");
const rows = () => [...menu().querySelectorAll<HTMLButtonElement>("[role=menuitem], [role=menuitemcheckbox]")];
const menuIds = () => rows().map((b) => b.dataset.testid);
const toolIds = () => [...within(screen.getByTestId("canvas-toolbar")).getAllByRole("button")].map((b) => b.dataset.testid).filter((id) => id?.startsWith("canvas-tool-"));
const viewport = () => window.stash!.canvas!.viewport();

const openAdd = (want = ADD) => {
  click("canvas-tool-new-frame");
  const actions = [...screen.getByTestId("maker-new-frame-menu").querySelectorAll<HTMLButtonElement>('[data-testid^="canvas-tool-add-"]')];
  expect(actions.map((b) => b.dataset.testid)).toEqual(want);
  return actions;
};

function renderWithCard(width = 1440, opts: { chat?: boolean; empty?: boolean; height?: number } = {}) {
  const doc = createCanvasDoc();
  if (!opts.empty) ops.placeItem(doc, { itemId: "item-a", itemKind: "image", x: 0, y: 0, cache: { title: "Blue chair", width: 400, height: 500 } }, LOCAL);
  return renderHost(width, doc, { height: opts.height ?? 900, chat: opts.chat ?? false, generation: !!opts.chat });
}

function mountMeasured(doc = createCanvasDoc(), initialViewport?: ReturnType<typeof viewport>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AgentCapabilityProvider capabilities={{ agent: true, generation: true, authorityKey: null }}>
        <CanvasHost doc={doc} canvasId="test" initialViewport={initialViewport} />
      </AgentCapabilityProvider>
    </QueryClientProvider>,
  );
}

beforeAll(installGeometry);
afterAll(removeGeometry);
beforeEach(() => {
  __resetAgentStores(); localStorage.clear();
  mockFetch({ "GET /api/items": () => json({ items: [], pageInfo: { nextCursor: null, total: 0 } }), "GET /api/agent/conversations": () => json({ conversations: [] }) });
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  for (const r of document.querySelectorAll("[data-agent-dock-root]")) r.remove();
  phone.pillH = 52; setWindow(1024, 768);
});

describe("left rail & More menu", () => {
  it("shows all 25 tools across rail, Add, and More in original order (wide & 390)", async () => {
    const doc = createCanvasDoc();
    ops.placeItem(doc, { itemId: "item-a", itemKind: "image", x: 0, y: 0, cache: { title: "Blue chair", width: 400, height: 500 } }, LOCAL);
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    renderHost(1440, doc, { height: 900, chat: false });
    const bar = screen.getByTestId("canvas-toolbar");
    expect([rail().contains(bar), bar.getAttribute("role"), bar.getAttribute("aria-label"), bar.getAttribute("aria-orientation")]).toEqual([true, "toolbar", "Canvas tools", "vertical"]);
    const idle = openAdd(ADD.slice(0, 2));
    expect(idle.map((b) => [b.getAttribute("aria-label"), b.textContent, b.disabled])).toEqual([["Add note card", "Note", false], ["Add checklist card", "Checklist", false]]);
    fireEvent.keyDown(idle[0]!, { key: "Escape" });
    click("canvas-tool-more");
    expect([menuIds(), document.activeElement]).toEqual([MORE_IDLE, rows()[0]]);
    fireEvent.keyDown(menu(), { key: "Escape" });
    selectByTestId(`maker-frame-${f}`);
    const actions = openAdd();
    expect(actions.every((b) => !b.disabled)).toBe(true);
    const rect = screen.getByTestId("canvas-tool-add-rect");
    expect([rect.classList.contains("text-left"), rect.querySelector("svg")?.classList.contains("shrink-0"), rect.getAttribute("aria-label"), rect.textContent]).toEqual([true, true, "Add rectangle", "Rectangle"]);
    fireEvent.keyDown(actions[0]!, { key: "Escape" });
    expect(toolIds()).toEqual([...RAIL_WIDE, "canvas-tool-more", "canvas-tool-settings"]);
    click("canvas-tool-more");
    expect(menuIds()).toEqual(MORE_WIDE);
    expect([...toolIds().filter((id) => id !== "canvas-tool-more" && id !== "canvas-tool-settings"), ...actions.map((b) => b.dataset.testid), ...menuIds()].sort()).toEqual([...OLD_TOOLBAR].sort());
    const snap = screen.getByTestId("canvas-tool-snap");
    expect([snap.getAttribute("aria-label"), snap.textContent, screen.getByTestId("canvas-tool-arrange-forward").getAttribute("aria-label")]).toEqual(["Snapping on (S; hold Alt to drag without)", "SnapS", "Bring forward (])"]);
    resetCase();

    renderHost(390, doc, { height: 900, chat: false });
    click("canvas-tool-more"); expect(menuIds()).toEqual(MORE_IDLE);
    fireEvent.keyDown(menu(), { key: "Escape" });
    selectByTestId(`maker-frame-${f}`);
    click("canvas-tool-more"); expect(menuIds()).toEqual(MORE_WIDE);
    fireEvent.keyDown(menu(), { key: "Escape" });
    const narrowAdd = openAdd();
    expect(narrowAdd.every((b) => !b.disabled)).toBe(true);
    const all = new Set([...toolIds(), ...MORE_WIDE, ...narrowAdd.map((b) => b.dataset.testid), "canvas-tool-recipe"]);
    all.delete("canvas-tool-settings"); all.delete("canvas-tool-more");
    expect([...all].sort()).toEqual([...OLD_TOOLBAR].sort());
  });

  it("More menu handles shortcuts, states, actions, keyboard navigation, dismissal, and outside-press protection", async () => {
    const { doc } = renderWithCard();
    const more = screen.getByTestId("canvas-tool-more");
    expect([more.getAttribute("aria-haspopup"), more.getAttribute("aria-expanded")]).toEqual(["menu", "false"]);
    click("canvas-tool-more");
    expect([more.getAttribute("aria-expanded"), more.getAttribute("aria-controls"), menu().style.left]).toEqual(["true", menu().id, "72px"]);
    fireEvent.keyDown(menu(), { key: "Escape" });
    const [node] = ops.listItemNodes(doc);
    selectByTestId(`canvas-node-${node!.id}`);
    click("canvas-tool-more");
    expect(menuIds()).toEqual(MORE_WIDE);
    const kbd = (id: string) => screen.getByTestId(id).querySelector("kbd")?.textContent;
    expect([kbd("canvas-tool-lock"), kbd("canvas-tool-arrange-front"), kbd("canvas-tool-arrange-forward"), kbd("canvas-tool-arrange-backward"), kbd("canvas-tool-arrange-back"), kbd("canvas-tool-explode")]).toEqual(["⇧⌘L", "⌘]", "]", "[", "⌘[", undefined]);
    expect(screen.getByTestId("canvas-tool-arrange-forward").getAttribute("aria-keyshortcuts")).toBe("BracketRight");
    expect(NEEDS_SELECTION.filter((id) => (screen.getByTestId(id) as HTMLButtonElement).disabled)).toEqual(["canvas-tool-explode", "canvas-tool-detach"]);
    expect([screen.getByTestId("canvas-tool-tray").getAttribute("role"), screen.getByTestId("canvas-tool-tray").getAttribute("aria-checked"), document.activeElement]).toEqual(["menuitemcheckbox", "false", screen.getByTestId("canvas-tool-zoom-out")]);
    for (const dismiss of [() => fireEvent.keyDown(menu(), { key: "Escape" }), () => fireEvent.keyDown(menu(), { key: "Tab" }), () => fireEvent.pointerDown(document.body, { button: 0 }), () => act(() => void window.dispatchEvent(new Event("resize")))]) {
      dismiss(); expect([screen.queryByTestId("canvas-more-menu"), document.activeElement]).toEqual([null, more]); click("canvas-tool-more");
    }
    fireEvent.pointerDown(screen.getByTestId("canvas-world"), { button: 0 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"));
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    click("canvas-tool-more"); click("canvas-tool-more"); expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    click("canvas-tool-more"); click("canvas-tool-tray");
    expect([screen.queryByTestId("canvas-more-menu"), document.activeElement?.getAttribute("aria-selected"), sidebar()!.dataset.tab]).toEqual([null, "true", "assets"]);
    click("canvas-tool-more"); click("canvas-tool-tray");
    expect([sidebar(), document.activeElement]).toEqual([null, more]);

    selectByTestId(`canvas-node-${node!.id}`);
    click("canvas-tool-more");
    const live = rows().filter((r) => !r.disabled);
    expect([live.length > 2, document.activeElement]).toEqual([true, live[0]]);
    fireEvent.keyDown(menu(), { key: "ArrowDown" }); expect(document.activeElement).toBe(live[1]);
    fireEvent.keyDown(menu(), { key: "ArrowUp" }); fireEvent.keyDown(menu(), { key: "ArrowUp" }); expect(document.activeElement).toBe(live.at(-1));
    fireEvent.keyDown(menu(), { key: "Home" }); expect(document.activeElement).toBe(live[0]);
    click("canvas-tool-lock");
    expect([screen.queryByTestId("canvas-more-menu"), document.activeElement, ops.listItemNodes(doc)[0]!.locked]).toEqual([null, more, true]);
    click("canvas-tool-more"); expect(screen.getByTestId("canvas-tool-lock").getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(menu(), { key: "Escape" });

    click("canvas-rail-layers");
    fireEvent.pointerDown(screen.getByTestId("canvas-tool-zoom"), { button: 0 }); expect(sidebar()).toBeTruthy();
    click("canvas-tool-more"); fireEvent.pointerDown(screen.getByTestId("canvas-tool-fit"), { button: 0 }); expect(sidebar()).toBeTruthy();
    fireEvent.pointerDown(screen.getByTestId("canvas-world"), { button: 0 });
    await waitFor(() => expect(sidebar()).toBeNull());
  });

  it("floats inside its column and opens the library from an empty canvas", async () => {
    renderWithCard(1440, { empty: true });
    const nav = screen.getByTestId("canvas-navigation"), capsule = screen.getByTestId("canvas-toolbar").parentElement!;
    expect([rail().classList.contains("pointer-events-none"), nav.closest(".glass"), capsule.closest(".glass"), capsule.classList.contains("pointer-events-auto")]).toEqual([true, nav, capsule, true]);
    const empty = screen.getByTestId("canvas-empty"), open = within(empty).getByRole("button", { name: "Open library" });
    fireEvent.pointerDown(open, { button: 0, clientX: 600, clientY: 400 });
    expect(screen.queryByTestId("canvas-marquee")).toBeNull();
    fireEvent.click(open);
    expect([(await screen.findByTestId("canvas-sidebar")).dataset.tab, within(empty).queryByRole("button")]).toEqual(["assets", null]);
  });

  it("moved-tool shortcuts work with More closed (wide & 390 Snap)", () => {
    const { doc } = renderWithCard();
    ops.placeItem(doc, { itemId: "item-b", itemKind: "image", x: 600, y: 0, cache: { title: "Red lamp", width: 400, height: 500 } }, LOCAL);
    const host = screen.getByTestId("canvas-host");
    const [a, b] = ops.listItemNodes(doc).map((n) => n.id) as [string, string];
    selectByTestId(`canvas-node-${a}`); host.focus();
    const order = () => ops.listItemNodes(doc).map((n) => n.id);
    fireEvent.keyDown(host, { key: "]" }); expect(order()).toEqual([b, a]);
    fireEvent.keyDown(host, { key: "[" }); expect(order()).toEqual([a, b]);
    fireEvent.keyDown(host, { key: "]", metaKey: true }); expect(order()).toEqual([b, a]);
    fireEvent.keyDown(host, { key: "[", metaKey: true }); expect(order()).toEqual([a, b]);
    fireEvent.keyDown(host, { key: "L", metaKey: true, shiftKey: true }); expect(ops.listItemNodes(doc).find((n) => n.id === a)!.locked).toBe(true);
    fireEvent.keyDown(host, { key: "L", metaKey: true, shiftKey: true }); expect(ops.listItemNodes(doc).find((n) => n.id === a)!.locked).toBe(false);
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    fireEvent.keyDown(host, { key: "Delete" }); expect(order()).toEqual([b]);
    resetCase();

    renderWithCard(390);
    const h2 = screen.getByTestId("canvas-host"); h2.focus();
    expect(screen.queryByTestId("canvas-tool-snap")).toBeNull();
    const snapOn = () => { click("canvas-tool-more"); const on = screen.getByTestId("canvas-tool-snap").getAttribute("aria-checked"); fireEvent.keyDown(menu(), { key: "Escape" }); return on; };
    expect(snapOn()).toBe("true");
    h2.focus(); fireEvent.keyDown(h2, { key: "s" }); expect(snapOn()).toBe("false");
  });

  it("expands/collapses sidebar, persists, checks document order, bottom desktop fit, chat foot, and target sizing", async () => {
    expect(["ui-md", "ui-icon", "max-sm:min-h-11", "pointer-coarse:min-h-11"].filter((c) => !RAIL_BUTTON.split(" ").includes(c))).toEqual([]);
    const first = renderWithCard(1440, { empty: true });
    expect(within(rail()).getAllByRole("button").length * 40 + 16 + 17 + 13).toBeLessThanOrEqual(900);
    expect(screen.getByTestId("canvas-empty").style.left).toBe("64px");
    click("canvas-sidebar-toggle");
    const bar = await screen.findByTestId("canvas-sidebar");
    expect([screen.getByTestId("canvas-sidebar-toggle").getAttribute("aria-expanded"), screen.getByTestId("canvas-empty").style.left, JSON.parse(localStorage.getItem(SIDEBAR_KEY)!).open]).toEqual(["true", `${64 + parseFloat(bar.style.width)}px`, true]);
    const [world, chat] = [screen.getByTestId("canvas-world"), document.querySelector("[data-agent-dock-root]")!];
    expect([!!(rail().compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING), !!(bar.compareDocumentPosition(world) & Node.DOCUMENT_POSITION_FOLLOWING), !!(world.compareDocumentPosition(chat) & Node.DOCUMENT_POSITION_FOLLOWING), [...document.querySelectorAll<HTMLElement>("[tabindex]")].filter((el) => el.tabIndex > 0)]).toEqual([true, true, true, []]);
    first.unmount();

    const second = renderWithCard();
    expect(await screen.findByTestId("canvas-sidebar")).toBeTruthy();
    shortcut(window); await waitFor(() => expect(sidebar()).toBeNull());
    second.unmount(); renderWithCard(); expect(sidebar()).toBeNull();
    for (const tab of ["layers", "chats", "assets"] as const) {
      click(`canvas-rail-${tab}`);
      expect([(await screen.findByTestId("canvas-sidebar")).dataset.tab, screen.getByTestId(`canvas-rail-${tab}`).getAttribute("aria-pressed"), sidebar()!.style.left]).toEqual([tab, "true", "64px"]);
      click(`canvas-rail-${tab}`); await waitFor(() => expect(sidebar()).toBeNull());
    }
    click("canvas-rail-layers"); click("canvas-rail-assets");
    expect([screen.getAllByTestId("canvas-sidebar").length, sidebar()!.dataset.tab]).toEqual([1, "assets"]);
    resetCase();

    const { doc } = renderWithCard(1440, { chat: true, empty: true });
    const inputs = () => [...document.querySelectorAll<HTMLElement>("textarea, input:not([type]), input[type=text], input[type=search]")].filter((el) => !el.closest('[data-testid="canvas-rail"], [data-testid="canvas-sidebar"]'));
    expect(inputs()).toHaveLength(0);
    fireEvent.click(within(await screen.findByTestId("agent-pill")).getByTestId("agent-dock-toggle"));
    await waitFor(() => expect(inputs()).toHaveLength(1));
    fireEvent.click(document.querySelector<HTMLElement>('[data-testid="agent-tools-toggle"]')!);
    fireEvent.click(document.querySelector<HTMLElement>('[data-testid="agent-image-toggle"]')!);
    await waitFor(() => expect(screen.getByTestId("prompt-input")).toBeTruthy());
    expect(new Set(inputs().map((el) => el.closest("[data-agent-dock-root]"))).size).toBe(1);
    click("canvas-tool-settings"); click("canvas-tool-rail-bottom");
    shortcut(window);
    const col = await screen.findByTestId("canvas-sidebar");
    expect(col.style.left).toBe("0px");
    const fid = act(() => createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Study" }, LOCAL)) as unknown as string;
    void fid;
    const frameId = ops.listItemNodes(doc).length ? "" : [...doc.getMap("artboards").keys()][0]!;
    fireEvent.click(await screen.findByTestId(`canvas-layer-row-${frameId}`));
    fireEvent.click(moreTool("canvas-tool-fit"));
    expect(screen.getByTestId("maker-inspector").style.bottom).toBe("68px");
    const vp = viewport();
    const frame = getFrame(doc, frameId)!;
    expect([vp.x - (frame.width * vp.zoom) / 2 > parseFloat(col.style.width), vp.x + (frame.width * vp.zoom) / 2 < 1440 - 292, vp.y + (frame.height * vp.zoom) / 2 < 900 - 56 - 76]).toEqual([true, true, true]);
    fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "s" });
    expect(moreTool("canvas-tool-snap").getAttribute("aria-checked")).toBe("false");
    resetCase();

    const d390 = createCanvasDoc();
    ops.placeItem(d390, { itemId: "item-a", itemKind: "image", x: 0, y: 0, cache: { title: "Blue chair", width: 400, height: 500 } }, LOCAL);
    const f390 = createFrame(d390, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    renderHost(390, d390, { height: 900, chat: false });
    expect([rail().style.width, rail().style.bottom, screen.getByTestId("canvas-tool-zoom").className.includes("min-w-14")]).toEqual(["52px", "76px", false]);
    selectByTestId(`maker-frame-${f390}`); click("maker-inspector-open");
    expect([toolIds(), (within(rail()).getAllByRole("button").length + 1) * 44 + 16 + 4 + 4 + 9 + 8 + 1 <= 844 - Math.ceil(844 * 0.46) - 16, screen.getByTestId("canvas-toolbar-scroll").contains(screen.getByTestId("canvas-tool-settings"))]).toEqual([["canvas-tool-new-frame", "canvas-tool-delete", "canvas-tool-more", "canvas-tool-settings"], true, false]);
  });
});

describe("rail geometry, dock clearance & phone regression", () => {
  it("floating chat leaves Inspector/status untouched; resize keeps pin; 390 rail clears Inspector/chat; active switch keeps focus", async () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    renderHost(1440, doc);
    selectByTestId(`maker-frame-${f}`); await settle();
    const before = { inspector: screen.getByTestId("maker-inspector").style.right, status: screen.getByTestId("canvas-status").parentElement!.style.right };
    expect(before.inspector).toBe("12px");
    click("agent-dock-toggle"); await waitFor(() => expect(dock().dataset.testid).toBe("agent-dock"));
    await settle(); await settle();
    expect([dock().hasAttribute("data-pinned"), screen.getByTestId("maker-inspector").style.right, screen.getByTestId("canvas-status").parentElement!.style.right]).toEqual([false, before.inspector, before.status]);
    resetCase();

    storeSidebar({ open: true, tab: "layers", pinned: true });
    const h = renderHost(1440, createCanvasDoc());
    await pinDock();
    const hint = screen.getByTestId("canvas-empty");
    expect([hint.style.left, hint.style.right]).toEqual([`${64 + parseFloat(sidebar()!.style.width)}px`, `${PIN}px`]);
    for (const [w, fit] of [[964, "column"], [963, "sheet"], [1440, "column"]] as const) {
      await h.resize(w); expect([sidebar()!.dataset.fit, dock().hasAttribute("data-pinned")]).toEqual([fit, true]);
    }
    resetCase();

    renderHost(660, createCanvasDoc());
    click("agent-dock-toggle"); await waitFor(() => expect(dock().dataset.testid).toBe("agent-dock")); await settle();
    if (!within(dock()).queryByTestId("agent-pin")) fireEvent.click(await within(dock()).findByTestId("agent-expand"));
    expect(await within(dock()).findByTestId("agent-pin")).toBeTruthy();
    resetCase();

    const d2 = createCanvasDoc();
    const f2 = createFrame(d2, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    renderHost(390, d2);
    const dir = screen.getByTestId("inspo-direction");
    expect([dir.style.getPropertyValue("--dir-phone-left"), dir.className.includes("max-sm:left-(--dir-phone-left)")]).toEqual([`${RAIL_WIDTH_NARROW + 8}px`, true]);
    await settle(); expect(rail().style.bottom).toBe(`${16 + 52 + 8}px`);
    phone.pillH = 158; await settle(); await settle(); expect(rail().style.bottom).toBe(`${16 + 158 + 8}px`);
    selectByTestId(`maker-frame-${f2}`); await settle();
    const chip = screen.getByTestId("maker-inspector-open");
    expect(parseFloat(chip.style.left)).toBeGreaterThanOrEqual(RAIL_WIDTH_NARROW + 8);
    fireEvent.click(chip); await settle();
    expect([rail().hidden, rail().style.bottom]).toEqual([false, "calc(46dvh + 16px)"]);
    click("canvas-rail-layers"); await settle(); expect(sidebar()!.dataset.fit).toBe("sheet");
    resetCase();

    renderHost(1440, createCanvasDoc());
    const layers = screen.getByTestId("canvas-rail-layers");
    layers.focus(); fireEvent.click(layers); await screen.findByTestId("canvas-sidebar");
    fireEvent.click(within(sidebar()!).getByTestId("canvas-sidebar-tab-assets"));
    const assets = screen.getByTestId("canvas-rail-assets");
    assets.focus(); fireEvent.click(assets); await act(async () => undefined);
    expect([sidebar(), document.activeElement]).toEqual([null, assets]);
  });

  it.each(["left", "collapsed", "bottom"])("keeps Back & Canvases inset beside %s rail", (pos) => {
    vi.stubGlobal("innerWidth", 390); vi.stubGlobal("innerHeight", 844);
    localStorage.setItem("stash.canvas.rail", pos);
    mountMeasured();
    const group = screen.getByTestId("canvas-navigation");
    const back = within(group).getByRole("link", { name: "Back to library" });
    expect([back.textContent, back.getAttribute("href"), group.style.left]).toEqual(["Back", "/", pos === "left" ? "64px" : "12px"]);
    expect(within(group).queryByRole("link", { name: "Canvases" })).toBeNull();
    if (pos !== "collapsed") expect(within(rail()).getByRole("link", { name: "Canvases" }).getAttribute("href")).toBe("/canvas");
    if (pos !== "bottom") expect(group.contains(screen.getByTestId("canvas-rail-toggle"))).toBe(true);
  });

  it.each([
    ["/w/team/boards?sort=recent", true], ["/w/team/b/inspiration", true], ["/w/team/canvas", true],
    ["/w/other/boards", false], ["/w/team/api/boards", false], ["https://example.org/w/team/boards", false], [null, false],
  ] as const)("in-app Back history guard (%s -> %s)", (previous, returns) => {
    vi.stubGlobal("innerWidth", 390); vi.stubGlobal("innerHeight", 844);
    const original = location.href;
    history.replaceState({}, "", "/w/team/canvas/test");
    try {
      const goBack = vi.spyOn(history, "back").mockImplementation(() => {});
      const current = { url: location.href, index: previous ? 1 : 0 };
      vi.stubGlobal("navigation", Object.assign(new EventTarget(), { currentEntry: current, entries: () => (previous ? [{ url: new URL(previous, location.href).href }, current] : [current]) }));
      mountMeasured();
      const back = screen.getByRole("link", { name: "Back to library" });
      expect([back.getAttribute("href"), screen.getByRole("link", { name: "Canvases" }).getAttribute("href")]).toEqual(["/w/team", "/w/team/canvas"]);
      let prevented = false;
      document.addEventListener("click", (e) => { prevented = e.defaultPrevented; e.preventDefault(); }, { once: true });
      fireEvent.click(back);
      expect([prevented, goBack.mock.calls.length]).toEqual([returns, returns ? 1 : 0]);
    } finally { history.replaceState({}, "", original); }
  });

  it("collapses/expands toolbar, centres desktop views, handles landscape/short phone, bottom chat anchor, and snap", () => {
    vi.stubGlobal("innerWidth", 390); vi.stubGlobal("innerHeight", 844);
    const first = mountMeasured();
    fireEvent.wheel(screen.getByTestId("canvas-world"), { deltaX: 42, deltaY: 32 });
    const before = viewport();
    const btn = screen.getByRole("button", { name: "Collapse toolbar" });
    expect(btn.getAttribute("aria-controls")).toBe(screen.getByTestId("canvas-toolbar").id);
    btn.focus(); fireEvent.click(btn);
    expect([document.activeElement, btn.getAttribute("aria-expanded"), screen.queryByRole("toolbar", { name: "Canvas tools" }), viewport()]).toEqual([btn, "false", null, before]);
    first.unmount(); mountMeasured(); expect(viewport().x).toBe(195);
    click("canvas-rail-toggle"); expect([localStorage.getItem("stash.canvas.rail"), viewport().x]).toEqual(["left", 195]);
    resetCase();

    vi.stubGlobal("innerWidth", 1440); vi.stubGlobal("innerHeight", 900);
    for (const [pos, x, y] of [["left", 752, 450], ["bottom", 720, 422]] as const) {
      localStorage.setItem("stash.canvas.rail", pos);
      const u = mountMeasured();
      expect(viewport()).toEqual({ x, y, zoom: 1 });
      fireEvent.click(moreTool("canvas-tool-fit")); expect(viewport()).toEqual({ x, y, zoom: 1 });
      u.unmount();
    }
    localStorage.setItem("stash.canvas.rail", "collapsed"); storeSidebar({ open: true, tab: "layers", pinned: true }); localStorage.setItem("stash.tray.width", "400");
    mountMeasured(); expect([rail().style.left, viewport().x]).toEqual(["400px", 920]);
    resetCase();

    mountMeasured(); click("canvas-rail-layers");
    const bar = sidebar(); const tog = screen.getByRole("button", { name: "Collapse toolbar" });
    fireEvent.pointerDown(tog); fireEvent.click(tog); expect([sidebar(), parseFloat(rail().style.left) > 0]).toEqual([bar, true]);
    click("canvas-sidebar-close"); expect([document.activeElement, rail().style.left]).toEqual([tog, "0px"]);
    shortcut(window); expect([!!sidebar(), tog.getAttribute("aria-expanded")]).toEqual([true, "false"]);
    click("canvas-sidebar-close"); fireEvent.click(tog); fireEvent.click(moreTool("canvas-tool-fit")); expect(viewport().x).toBe(752);
    resetCase();

    // Landscape 568x320 & short 390x664
    vi.stubGlobal("innerWidth", 568); vi.stubGlobal("innerHeight", 320);
    const d1 = createCanvasDoc();
    const f1 = createFrame(d1, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Study" }, LOCAL);
    mountMeasured(d1);
    expect([rail().style.bottom, screen.queryByTestId("canvas-rail-layers"), screen.getByTestId("canvas-toolbar-scroll").contains(screen.getByTestId("canvas-tool-more"))]).toEqual(["76px", null, true]);
    click("canvas-sidebar-toggle"); click(`canvas-layer-row-${f1}`); click("maker-inspector-open");
    expect(screen.getByTestId("canvas-toolbar").className).toContain("overflow-y-auto");
    const gear = screen.getByTestId("canvas-tool-settings");
    click("canvas-tool-settings"); click("canvas-tool-rail-bottom"); expect(document.activeElement).toBe(gear);
    click("canvas-tool-settings"); click("canvas-tool-rail-left"); expect(document.activeElement).toBe(gear);
    resetCase();

    vi.stubGlobal("innerWidth", 390); vi.stubGlobal("innerHeight", 664);
    const d2 = createCanvasDoc();
    const f2 = createFrame(d2, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Study" }, LOCAL);
    const img = addLayer(d2, { frameId: f2, width: 200, height: 200, itemId: "item-a", itemKind: "image", media: { root: "store", path: "test.png" }, mediaKind: "image" }, LOCAL);
    const txt = addText(d2, { frameId: f2, text: "Title", width: 300, height: 60 }, LOCAL);
    setVisible(d2, [txt], false, LOCAL);
    mountMeasured(d2); click("canvas-rail-layers");
    for (const el of screen.getAllByRole("tab")) expect(el.className).toContain("max-sm:min-h-11");
    const hidden = screen.getByTestId(`canvas-layer-row-${txt}`);
    expect([screen.getByTestId("canvas-sidebar-close").className.includes("max-sm:size-11"), hidden.className.includes("opacity-50"), hidden.className.includes("text-muted-foreground"), hidden.className.includes("focus-visible:-outline-offset-2")]).toEqual([true, false, true, true]);
    click(`canvas-layer-row-${img}`); click("maker-inspector-open");
    expect([!!screen.getByTestId("canvas-tool-recipe"), !!screen.getByTestId("canvas-tool-delete"), !!screen.getByTestId("canvas-tool-more"), within(rail()).getAllByRole("button").length * 44 + 16 + 9 + 8 + 1 <= 664 - Math.ceil(664 * 0.46) - 16]).toEqual([true, true, true, true]);
    resetCase();

    // Bottom rail chat anchor, saved viewport, and Settings snap toggle
    vi.stubGlobal("innerHeight", 844);
    localStorage.setItem("stash.canvas.rail", "bottom");
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) { return new DOMRect(0, 0, 390, this.dataset.testid === "agent-layer" ? 788 : 844); });
    mountMeasured();
    expect([screen.getByTestId("agent-pill").closest("aside")!.style.height, screen.queryByTestId("canvas-rail-toggle")]).toEqual(["788px", null]);
    spy.mockRestore(); resetCase();

    const saved = { x: -243, y: 852, zoom: 2.4 };
    const u = mountMeasured(createCanvasDoc(), saved);
    click("canvas-tool-settings");
    expect(screen.getByRole("menuitemradio", { name: "Left" }).getAttribute("aria-checked")).toBe("true");
    click("canvas-tool-rail-bottom");
    expect([document.activeElement, viewport()]).toEqual([screen.getByTestId("canvas-tool-settings"), saved]);
    u.unmount(); mountMeasured();
    expect([rail().dataset.position, screen.getByTestId("canvas-toolbar").getAttribute("aria-orientation")]).toEqual(["bottom", "horizontal"]);
    click("canvas-tool-settings"); click("canvas-tool-settings-snap"); expect(localStorage.getItem("stash:canvas-snap")).toBe("off");
    fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "s" }); click("canvas-tool-settings");
    expect(screen.getByTestId("canvas-tool-settings-snap").getAttribute("aria-checked")).toBe("true");
  });

  it.each(["left", "bottom"])("centres starter and fits board above Inspector with %s rail", (pos) => {
    vi.stubGlobal("innerWidth", 390); vi.stubGlobal("innerHeight", 844);
    localStorage.setItem("stash.canvas.rail", pos);
    const d1 = createCanvasDoc();
    ops.placeItem(d1, { itemId: "item-a", itemKind: "image", x: 0, y: 0, width: 320, height: 320, cache: { title: "Study" } }, LOCAL);
    mountMeasured(d1);
    const v0 = viewport();
    expect([v0.zoom, v0.x - 160 > (pos === "bottom" ? 0 : 52), v0.x + 160 < 390, v0.y + 160 < 844 - 76 - (pos === "bottom" ? 56 : 0)]).toEqual([1, true, true, true]);
    fireEvent.wheel(screen.getByTestId("canvas-world"), { deltaX: 20, deltaY: -40 });
    click("canvas-tool-settings"); click(pos === "left" ? "canvas-tool-rail-bottom" : "canvas-tool-rail-left");
    expect(viewport()).toEqual({ x: v0.x - 20, y: v0.y + 40, zoom: 1 });
    resetCase();

    localStorage.setItem("stash.canvas.rail", pos);
    const d2 = createCanvasDoc();
    const fid = createFrame(d2, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Study" }, LOCAL);
    const img = addLayer(d2, { frameId: fid, width: 200, height: 200, itemId: "item-a", itemKind: "image", media: { root: "store", path: "test.png" }, mediaKind: "image" }, LOCAL);
    mountMeasured(d2); click("canvas-rail-layers"); click(`canvas-layer-row-${img}`); click("maker-inspector-open");
    const h = pos === "bottom" ? 56 : 0;
    expect([screen.getByTestId("maker-inspector").style.bottom, screen.getByTestId("agent-layer").style.bottom]).toEqual([`${h + 8}px`, `${h}px`]);
    rail().getBoundingClientRect = () => new DOMRect(0, h ? 788 : 0, h ? 390 : 52, h || 439);
    screen.getByTestId("canvas-tool-more").getBoundingClientRect = () => new DOMRect(h ? 280 : 4, h ? 794 : 340, 44, 44);
    click("canvas-tool-more");
    const m = menu();
    expect([parseFloat(m.style.left) + 280 < 390, parseFloat(m.style.top) + parseFloat(m.style.maxHeight) < (h ? 788 : 439)]).toEqual([true, true]);
    fireEvent.click(moreTool("canvas-tool-fit"));
    const vp = viewport(); const frame = getFrame(d2, fid)!;
    expect([vp.y + (frame.height / 2) * vp.zoom < 844 - 844 * 0.46 - h - 8, vp.x - (frame.width / 2) * vp.zoom > (h ? 0 : 52)]).toEqual([true, true]);
    fireEvent.click(within(screen.getByTestId("maker-inspector")).getByRole("button", { name: "Add ellipse" }));
    expect(frameChildren(d2, fid)).toHaveLength(2);
    click("canvas-tool-delete");
    expect(frameChildren(d2, fid).map((n) => n.id)).toEqual([img]);
  });

  it("supports scrubbing zoom %, docking the rail to all 4 edges with drag offset, and priority-ordered Add menu", () => {
    vi.stubGlobal("innerWidth", 1440); vi.stubGlobal("innerHeight", 900);
    mountMeasured();
    const zoomBtn = screen.getByTestId("canvas-tool-zoom");
    const initialZoom = viewport().zoom;
    fireEvent.pointerDown(zoomBtn, { button: 0, pointerId: 1, clientX: 30, clientY: 200 });
    fireEvent.pointerMove(zoomBtn, { button: 0, pointerId: 1, clientX: 30, clientY: 280 });
    fireEvent.pointerUp(zoomBtn, { button: 0, pointerId: 1, clientX: 30, clientY: 280 });
    expect(viewport().zoom).toBeGreaterThan(initialZoom);
    const zoomedIn = viewport().zoom;
    fireEvent.pointerDown(zoomBtn, { button: 0, pointerId: 2, clientX: 30, clientY: 200 });
    fireEvent.pointerMove(zoomBtn, { button: 0, pointerId: 2, clientX: 30, clientY: 100 });
    fireEvent.pointerUp(zoomBtn, { button: 0, pointerId: 2, clientX: 30, clientY: 100 });
    expect(viewport().zoom).toBeLessThan(zoomedIn);

    // Dock to top and right via settings and verify orientation
    click("canvas-tool-settings");
    click("canvas-tool-rail-top");
    expect([rail().dataset.position, screen.getByTestId("canvas-toolbar").getAttribute("aria-orientation")]).toEqual(["top", "horizontal"]);
    click("canvas-tool-settings");
    click("canvas-tool-rail-right");
    expect([rail().dataset.position, screen.getByTestId("canvas-toolbar").getAttribute("aria-orientation")]).toEqual(["right", "vertical"]);

    // Drag rail handle to bottom edge with custom horizontal offset
    const handle = screen.getByTestId("canvas-rail-drag");
    fireEvent.pointerDown(handle, { button: 0, pointerId: 3, clientX: 1410, clientY: 200 });
    fireEvent.pointerMove(handle, { button: 0, pointerId: 3, clientX: 400, clientY: 880 });
    fireEvent.pointerUp(handle, { button: 0, pointerId: 3, clientX: 400, clientY: 880 });
    expect(rail().dataset.position).toBe("bottom");
    expect(localStorage.getItem("stash.canvas.rail")).toBe("bottom");
    expect(Number(localStorage.getItem("stash.canvas.rail.offset"))).toBeGreaterThanOrEqual(0);

    // Add menu puts Site, Motion, Storyboard first and Clip, Ad at the bottom
    click("canvas-tool-new-frame");
    const groups = [...screen.getByTestId("maker-new-frame-menu").querySelectorAll<HTMLElement>('[role="group"]')].map((g) => g.getAttribute("aria-label"));
    expect(groups.slice(0, 3)).toEqual(["Site", "Motion", "Storyboard"]);
    expect(groups.slice(-2)).toEqual(["Clip", "Ad"]);
  });

  it("offsets a right-docked rail beside a side-pinned chat so it stays unobstructed", async () => {
    renderHost(1440, createCanvasDoc());
    click("canvas-tool-settings");
    click("canvas-tool-rail-right");
    expect([rail().dataset.position, rail().style.right]).toEqual(["right", "0px"]);
    await pinDock();
    expect(rail().style.right).toBe(`${PIN}px`);
    expect(screen.getByTestId("canvas-tool-settings")).toBeTruthy();
  });
});
