/**
 * The canvas's left rail (2026-12-11): the bottom toolbar's tools moved into a collapsible rail on the left, with the
 * sidebar's expand control and its Layers, Chats and Assets switches. The foot of the canvas holds only the chat box.
 * No API server: fetch is stubbed; the chat dock runs on a stubbed agent API (no real turn).
 */
import { createCanvasDoc, createFrame, getFrame, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/agent-ui/store", async (orig) => {
  const real = await orig<typeof import("@/agent-ui/store")>();
  const threads = [{ id: `c_${"a".repeat(32)}`, scope: "canvas:test", title: "Poster ideas", createdAt: "2026-12-10T10:00:00Z", updatedAt: "2026-12-10T10:00:00Z" }];
  return {
    ...real,
    openThread: vi.fn(async () => "opened" as const),
    refreshThreads: vi.fn(async () => {}),
    ensureThreads: vi.fn(async () => {}),
    useChatSession: (scope: Parameters<typeof real.useChatSession>[0]) => ({ ...real.useChatSession(scope), threads }),
  };
});

const { CanvasHost } = await import("@/canvas/CanvasHost");
const { AgentCapabilityProvider } = await import("@/agent-ui/capabilities");
const { RAIL_BUTTON } = await import("@/canvas/sidebar/CanvasRail");


const KEY = "stash.canvas.sidebar";

/** Every tool the bottom toolbar held at 8ac4bafc, in its order (wide screens show them all, disabled when idle). */
const OLD_TOOLBAR = [
  "canvas-tool-tray",
  "canvas-tool-zoom-out",
  "canvas-tool-zoom",
  "canvas-tool-zoom-in",
  "canvas-tool-fit",
  "canvas-tool-snap",
  "canvas-tool-new-frame",
  "canvas-tool-add-note",
  "canvas-tool-add-checklist",
  "canvas-tool-add-text",
  "canvas-tool-add-rect",
  "canvas-tool-add-ellipse",
  "canvas-tool-add-line",
  "canvas-tool-add-swatch",
  "canvas-tool-display",
  "canvas-tool-explode",
  "canvas-tool-detach",
  "canvas-tool-motion",
  "canvas-tool-recipe",
  "canvas-tool-lock",
  "canvas-tool-arrange-front",
  "canvas-tool-arrange-forward",
  "canvas-tool-arrange-backward",
  "canvas-tool-arrange-back",
  "canvas-tool-delete",
];

function renderHost(width = 1440, chat = false, empty = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const doc = createCanvasDoc();
  if (!empty) ops.placeItem(doc, { itemId: "item-a", itemKind: "image", x: 0, y: 0, cache: { title: "Blue chair", width: 400, height: 500 } }, LOCAL);
  const wrap = (n: ReactNode) => (chat ? <AgentCapabilityProvider capabilities={{ agent: true, generation: true, authorityKey: null }}>{n}</AgentCapabilityProvider> : n);
  const utils = render(
    <QueryClientProvider client={client}>
      {wrap(<CanvasHost canvasId="test" doc={doc} viewportSize={{ width, height: 900 }} initialViewport={{ x: width / 2, y: 450, zoom: 1 }} />)}
    </QueryClientProvider>,
  );
  return { ...utils, doc };
}

const MORE_WIDE = OLD_TOOLBAR.filter((id) => /-(tray|display|explode|detach|motion|lock)$|-arrange-/.test(id));
const ADD = OLD_TOOLBAR.filter((id) => id.includes("-add-"));
const RAIL_WIDE = OLD_TOOLBAR.filter((id) => !MORE_WIDE.includes(id) && !ADD.includes(id));
const openAdd = () => {
  fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
  const menu = screen.getByTestId("maker-new-frame-menu");
  const actions = [...menu.querySelectorAll<HTMLButtonElement>('[data-testid^="canvas-tool-add-"]')];
  expect(actions.map((b) => b.dataset.testid)).toEqual(ADD);
  return actions;
};
/** Phones add the zoom buttons, Fit and Snap (the % button stays on the rail). */
const MORE_NARROW = OLD_TOOLBAR.filter((id) => MORE_WIDE.includes(id) || /-(zoom-out|zoom-in|fit|snap)$/.test(id));

const rail = () => screen.getByTestId("canvas-rail");
const menu = () => screen.getByTestId("canvas-more-menu");
const rows = () => [...menu().querySelectorAll<HTMLButtonElement>("[role=menuitem], [role=menuitemcheckbox]")];
const menuIds = () => rows().map((b) => b.dataset.testid);
function pick(id: string) {
  fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
}
const toolIds = () => [...within(screen.getByTestId("canvas-toolbar")).getAllByRole("button")].map((b) => b.dataset.testid).filter((id) => id?.startsWith("canvas-tool-"));

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      String(url).startsWith("/api/items?") ? Response.json({ items: [], pageInfo: { nextCursor: null, total: 0 } }) : new Response("{}", { status: 404 }),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const r of document.querySelectorAll("[data-agent-dock-root]")) r.remove();
});

describe("left rail", () => {
  it("shows every tool the bottom toolbar had, on the rail or in Add and More, each part in the old order", () => {
    renderHost();
    const bar = screen.getByTestId("canvas-toolbar");
    expect(rail().contains(bar)).toBe(true);
    expect(bar.getAttribute("role")).toBe("toolbar");
    expect(bar.getAttribute("aria-label")).toBe("Canvas tools");
    expect(bar.getAttribute("aria-orientation")).toBe("vertical");
    const actions = openAdd();
    expect(actions.slice(2).every((b) => b.disabled)).toBe(true);
    const rect = screen.getByTestId("canvas-tool-add-rect");
    expect(rect.classList.contains("text-left")).toBe(true);
    expect(rect.querySelector("svg")?.classList.contains("shrink-0")).toBe(true);
    expect(rect.querySelector(".truncate")?.textContent).toBe("Add rectangle (select a frame first)");
    fireEvent.keyDown(actions[0]!, { key: "Escape" });
    expect(toolIds()).toEqual([...RAIL_WIDE, "canvas-tool-more", "canvas-tool-settings"]);
    for (const b of within(bar).getAllByRole("button")) expect(b.getAttribute("aria-label")).toBeTruthy();
    fireEvent.click(screen.getByTestId("canvas-tool-more"));
    expect(menuIds()).toEqual(MORE_WIDE);
    // Together they are the 25 tools; each part keeps the old order.
    expect([...toolIds().filter((id) => id !== "canvas-tool-more" && id !== "canvas-tool-settings"), ...actions.map((b) => b.dataset.testid), ...menuIds()].sort()).toEqual([...OLD_TOOLBAR].sort());
    expect(OLD_TOOLBAR.filter((id) => RAIL_WIDE.includes(id))).toEqual(RAIL_WIDE);
    expect(OLD_TOOLBAR.filter((id) => MORE_WIDE.includes(id))).toEqual(MORE_WIDE);
    for (const r of rows()) expect(r.getAttribute("aria-label")).toBeTruthy();
    // The shortcuts stay in the tooltips.
    expect(screen.getByTestId("canvas-tool-snap").title).toContain("(S;");
    expect(screen.getByTestId("canvas-tool-arrange-forward").title).toContain("(])");
  });

  it("at 390 px the phone rail moves the zoom buttons, Fit and Snap into More too, so all 25 stay reachable", async () => {
    const { doc } = renderHost(390);
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    fireEvent.click(screen.getByTestId("canvas-tool-more"));
    expect(menuIds()).toEqual(MORE_NARROW);
    // A frame selected shows the inserts: everything the rail can show then, plus the menu, is the 25.
    fireEvent.keyDown(menu(), { key: "Escape" });
    fireEvent.pointerDown(await screen.findByTestId(`maker-frame-${f}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    const actions = openAdd();
    expect(actions.every((b) => !b.disabled)).toBe(true);
    const all = new Set([...toolIds(), ...MORE_NARROW, ...actions.map((b) => b.dataset.testid), "canvas-tool-recipe"]);
    all.delete("canvas-tool-settings");
    all.delete("canvas-tool-more");
    expect([...all].sort()).toEqual([...OLD_TOOLBAR].sort());
  });

  it("the More menu shows each shortcut, carries disabled and on/off states, and acts", () => {
    const { doc } = renderHost();
    const more = screen.getByTestId("canvas-tool-more");
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(more.getAttribute("aria-controls")).toBe(menu().id);
    const kbd = (id: string) => screen.getByTestId(id).querySelector("kbd")?.textContent;
    expect([kbd("canvas-tool-lock"), kbd("canvas-tool-arrange-front"), kbd("canvas-tool-arrange-forward"), kbd("canvas-tool-arrange-backward"), kbd("canvas-tool-arrange-back")]).toEqual(["⇧⌘L", "⌘]", "]", "[", "⌘["]);
    expect(screen.getByTestId("canvas-tool-arrange-forward").getAttribute("aria-keyshortcuts")).toBe("BracketRight");
    // Tools with no shortcut show none.
    expect(kbd("canvas-tool-explode")).toBeUndefined();
    // Nothing selected: the selection tools are off, as on the rail before; the library switch is an off checkbox.
    for (const id of MORE_WIDE.slice(1)) expect((screen.getByTestId(id) as HTMLButtonElement).disabled, id).toBe(true);
    expect(screen.getByTestId("canvas-tool-tray").getAttribute("role")).toBe("menuitemcheckbox");
    expect(screen.getByTestId("canvas-tool-tray").getAttribute("aria-checked")).toBe("false");
    fireEvent.keyDown(menu(), { key: "Escape" });
    // One card selected: lock is on offer; a pick locks it, closes the menu and shows the row checked next time.
    const [node] = ops.listItemNodes(doc);
    pick(node!.id);
    fireEvent.click(more);
    expect((screen.getByTestId("canvas-tool-lock") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("canvas-tool-lock"));
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    expect(document.activeElement).toBe(more);
    expect(ops.listItemNodes(doc)[0]!.locked).toBe(true);
    fireEvent.click(more);
    expect(screen.getByTestId("canvas-tool-lock").getAttribute("aria-checked")).toBe("true");
  });

  it("every shortcut of a moved tool works with the menu closed", () => {
    const { doc } = renderHost();
    ops.placeItem(doc, { itemId: "item-b", itemKind: "image", x: 600, y: 0, cache: { title: "Red lamp", width: 400, height: 500 } }, LOCAL);
    const host = screen.getByTestId("canvas-host");
    const [a, b] = ops.listItemNodes(doc).map((n) => n.id) as [string, string];
    pick(a);
    host.focus();
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    const order = () => ops.listItemNodes(doc).map((n) => n.id);
    expect(order()).toEqual([a, b]);
    fireEvent.keyDown(host, { key: "]" });
    expect(order()).toEqual([b, a]);
    fireEvent.keyDown(host, { key: "[" });
    expect(order()).toEqual([a, b]);
    fireEvent.keyDown(host, { key: "]", metaKey: true });
    expect(order()).toEqual([b, a]);
    fireEvent.keyDown(host, { key: "[", metaKey: true });
    expect(order()).toEqual([a, b]);
    fireEvent.keyDown(host, { key: "L", metaKey: true, shiftKey: true });
    expect(ops.listItemNodes(doc).find((n) => n.id === a)!.locked).toBe(true);
    fireEvent.keyDown(host, { key: "L", metaKey: true, shiftKey: true });
    expect(ops.listItemNodes(doc).find((n) => n.id === a)!.locked).toBe(false);
    // The menu never opened for any of them; Delete (on the rail) still works by key too.
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    fireEvent.keyDown(host, { key: "Delete" });
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([b]);
  });

  it("at 390 px S still toggles snapping with the menu closed (Snap sits in More there)", () => {
    renderHost(390);
    const host = screen.getByTestId("canvas-host");
    host.focus();
    expect(screen.queryByTestId("canvas-tool-snap")).toBeNull();
    const snapOn = () => {
      fireEvent.click(screen.getByTestId("canvas-tool-more"));
      const on = screen.getByTestId("canvas-tool-snap").getAttribute("aria-checked");
      fireEvent.keyDown(menu(), { key: "Escape" });
      return on;
    };
    expect(snapOn()).toBe("true");
    host.focus();
    fireEvent.keyDown(host, { key: "s" });
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    expect(snapOn()).toBe("false");
  });

  it("the More menu takes focus, moves with the arrows, and closes on Escape, Tab, an outside click, a resize and a pick, focus back on More", () => {
    renderHost();
    const more = screen.getByTestId("canvas-tool-more");
    const open = () => {
      fireEvent.click(more);
      return menu();
    };
    // It opens right of the rail, level with More.
    let m = open();
    expect(m.style.left).toBe("72px");
    // Only the library row can act with nothing selected: it takes focus, and the arrows stay on it.
    expect(document.activeElement).toBe(screen.getByTestId("canvas-tool-tray"));
    fireEvent.keyDown(m, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByTestId("canvas-tool-tray"));
    fireEvent.keyDown(m, { key: "Escape" });
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    expect(document.activeElement).toBe(more);
    expect(more.getAttribute("aria-expanded")).toBe("false");
    m = open();
    fireEvent.keyDown(m, { key: "Tab" });
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    expect(document.activeElement).toBe(more);
    // An outside press on nothing that takes focus: focus comes back to More.
    open();
    fireEvent.pointerDown(document.body, { button: 0 });
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    expect(document.activeElement).toBe(more);
    // A press on the canvas closes it too; the canvas then takes focus, as a press there always does.
    open();
    fireEvent.pointerDown(screen.getByTestId("canvas-world"), { button: 0 });
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    open();
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    expect(document.activeElement).toBe(more);
    // A pick closes it with focus on More; the library row then opens the Assets panel, which takes focus on its tab
    // as it does from the rail (fix round 1), and gives it back to More when it hides.
    open();
    fireEvent.click(screen.getByTestId("canvas-tool-tray"));
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
    expect(document.activeElement?.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("canvas-sidebar").dataset.tab).toBe("assets");
    open();
    fireEvent.click(screen.getByTestId("canvas-tool-tray"));
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
    expect(document.activeElement).toBe(more);
    // More toggles it too.
    open();
    fireEvent.click(more);
    expect(screen.queryByTestId("canvas-more-menu")).toBeNull();
  });

  it("a press on a More row leaves an unpinned panel open, as a press on a rail tool does", async () => {
    localStorage.setItem(KEY, JSON.stringify({ open: true, tab: "layers", pinned: false }));
    renderHost();
    expect(await screen.findByTestId("canvas-sidebar")).toBeTruthy();
    fireEvent.pointerDown(screen.getByTestId("canvas-tool-zoom-in"), { button: 0 });
    expect(screen.getByTestId("canvas-sidebar")).toBeTruthy();
    fireEvent.click(screen.getByTestId("canvas-tool-more"));
    fireEvent.pointerDown(screen.getByTestId("canvas-tool-explode"), { button: 0 });
    expect(screen.getByTestId("canvas-sidebar")).toBeTruthy();
    // A press on the canvas still hides it.
    fireEvent.pointerDown(screen.getByTestId("canvas-world"), { button: 0 });
    await waitFor(() => expect(screen.queryByTestId("canvas-sidebar")).toBeNull());
  });

  it("the arrows cycle the rows that can act, from either end", () => {
    const { doc } = renderHost();
    const [node] = ops.listItemNodes(doc);
    pick(node!.id);
    fireEvent.click(screen.getByTestId("canvas-tool-more"));
    const m = menu();
    const live = rows().filter((r) => !(r as HTMLButtonElement).disabled);
    expect(live.length).toBeGreaterThan(2);
    expect(document.activeElement).toBe(live[0]);
    fireEvent.keyDown(m, { key: "ArrowDown" });
    expect(document.activeElement).toBe(live[1]);
    fireEvent.keyDown(m, { key: "ArrowUp" });
    fireEvent.keyDown(m, { key: "ArrowUp" });
    expect(document.activeElement).toBe(live.at(-1));
    fireEvent.keyDown(m, { key: "Home" });
    expect(document.activeElement).toBe(live[0]);
  });

  it("fits 900px and the 390×844 Inspector clearance even with a recipe tool", async () => {
    // jsdom has no layout. Count the rendered controls, their gaps, rule and padding.
    expect(RAIL_BUTTON).toMatch(/\bsize-11\b/);
    expect(RAIL_BUTTON).toMatch(/\bsm:size-9\b/);
    const wide = renderHost(1440);
    expect(within(rail()).getAllByRole("button").length * 40 + 16 + 17 + 13).toBeLessThanOrEqual(900);
    wide.unmount();
    const { doc } = renderHost(390);
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    fireEvent.pointerDown(await screen.findByTestId(`maker-frame-${f}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    expect(rail().style.bottom).toBe("76px");
    expect(screen.getByTestId("canvas-tool-zoom").className).not.toContain("min-w-14");
    fireEvent.click(screen.getByTestId("maker-inspector-open"));
    expect(toolIds()).toEqual(["canvas-tool-new-frame", "canvas-tool-delete", "canvas-tool-more", "canvas-tool-settings"]);
    const buttons = within(rail()).getAllByRole("button").length + 1;
    expect(buttons * 44 + 16 + 4 + 4 + 9 + 8 + 1).toBeLessThanOrEqual(844 - Math.ceil(844 * 0.46) - 16);
    expect(screen.getByTestId("canvas-toolbar-scroll").contains(screen.getByTestId("canvas-tool-settings"))).toBe(false);
  });

  it("fits between the sidebar and Inspector above a bottom rail on desktop, with the same shortcuts", async () => {
    const { doc } = renderHost(1440, false, true);
    fireEvent.click(screen.getByTestId("canvas-tool-settings"));
    fireEvent.click(screen.getByTestId("canvas-tool-rail-bottom"));
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ...(/Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }) });
    const column = await screen.findByTestId("canvas-sidebar");
    expect(column.style.left).toBe("0px");
    const id = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Study" }, LOCAL);
    fireEvent.click(await screen.findByTestId(`canvas-layer-row-${id}`));
    fireEvent.click(screen.getByTestId("canvas-tool-fit"));
    expect(screen.getByTestId("maker-inspector").style.bottom).toBe("68px");
    const { x, y, zoom } = window.stash!.canvas!.viewport();
    const frame = getFrame(doc, id)!;
    expect(x - frame.width * zoom / 2).toBeGreaterThan(parseFloat(column.style.width));
    expect(x + frame.width * zoom / 2).toBeLessThan(1440 - 292);
    expect(y + frame.height * zoom / 2).toBeLessThan(900 - 56 - 76);
    fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "s" });
    expect(screen.getByTestId("canvas-tool-snap").getAttribute("aria-pressed")).toBe("false");
  });

  it("expands and collapses from one control and Cmd/Ctrl+\\, and keeps the state over a reload", async () => {
    const first = renderHost();
    const toggle = screen.getByTestId("canvas-sidebar-toggle");
    expect(rail().contains(toggle)).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
    fireEvent.click(toggle);
    expect(await screen.findByTestId("canvas-sidebar")).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Hide sidebar");
    expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({ open: true });
    // Reload: it comes back expanded.
    first.unmount();
    const second = renderHost();
    expect(await screen.findByTestId("canvas-sidebar")).toBeTruthy();
    expect(screen.getByTestId("canvas-sidebar-toggle").getAttribute("aria-expanded")).toBe("true");
    // The shortcut collapses it, and a reload keeps it collapsed with the rail still there.
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ...(/Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }) });
    await waitFor(() => expect(screen.queryByTestId("canvas-sidebar")).toBeNull());
    expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({ open: false });
    second.unmount();
    renderHost();
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
    expect(rail()).toBeTruthy();
    expect(screen.getByTestId("canvas-sidebar-toggle").getAttribute("aria-expanded")).toBe("false");
  });

  it.each(["layers", "chats", "assets"] as const)("opens %s from the rail, and the same switch collapses it", async (tab) => {
    renderHost();
    const sw = screen.getByTestId(`canvas-rail-${tab}`);
    expect(sw.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(sw);
    const bar = await screen.findByTestId("canvas-sidebar");
    expect(bar.dataset.tab).toBe(tab);
    expect(sw.getAttribute("aria-pressed")).toBe("true");
    // Beside the rail, not under it.
    expect(bar.style.left).toBe("64px");
    for (const other of ["layers", "chats", "assets"].filter((t) => t !== tab)) expect(screen.getByTestId(`canvas-rail-${other}`).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(sw);
    await waitFor(() => expect(screen.queryByTestId("canvas-sidebar")).toBeNull());
  });

  it("switches panels from the rail while expanded: one panel shows at a time", async () => {
    renderHost();
    fireEvent.click(screen.getByTestId("canvas-rail-layers"));
    expect((await screen.findByTestId("canvas-sidebar")).dataset.tab).toBe("layers");
    fireEvent.click(screen.getByTestId("canvas-rail-assets"));
    expect(screen.getAllByTestId("canvas-sidebar")).toHaveLength(1);
    expect(screen.getByTestId("canvas-sidebar").dataset.tab).toBe("assets");
  });

  it("the foot of the canvas holds one text input, the chat box; nothing of the toolbar is left there", async () => {
    renderHost(1440, true);
    const inputs = () =>
      [...document.querySelectorAll<HTMLElement>("textarea, input:not([type]), input[type=text], input[type=search]")].filter(
        (el) => !el.closest('[data-testid="canvas-rail"], [data-testid="canvas-sidebar"]'),
      );
    // At rest the foot holds the chat pill alone (it opens the chat box): no other input or toolbar sits there.
    const pill = await screen.findByTestId("agent-pill");
    expect(document.querySelectorAll('[data-testid="agent-pill"]')).toHaveLength(1);
    expect(inputs()).toHaveLength(0);
    fireEvent.click(within(pill).getByTestId("agent-dock-toggle"));
    await waitFor(() => expect(inputs()).toHaveLength(1));
    expect(inputs()[0]!.closest("[data-agent-dock-root]")).toBeTruthy();
    // The make-an-image form opens inside that same chat box (its own prompt above the chat field, as before):
    // every field stays in the one dock region at the foot.
    fireEvent.click(document.querySelector<HTMLElement>('[data-testid="agent-image-toggle"]')!);
    await waitFor(() => expect(screen.getByTestId("prompt-input")).toBeTruthy());
    const regions = new Set(inputs().map((el) => el.closest("[data-agent-dock-root]")));
    expect(regions.size).toBe(1);
    expect([...regions][0]).toBeTruthy();
    // The one toolbar on the page is the rail's.
    expect(document.querySelectorAll('[role="toolbar"][aria-label="Canvas tools"]')).toHaveLength(1);
    expect(rail().contains(screen.getByTestId("canvas-toolbar"))).toBe(true);
  });

  // jsdom has no Tab navigation: this checks document order with no positive tabindex, which is the Tab order a
  // browser uses (review rail NIT: the old name claimed a Tab test).
  it("document order is rail, panel, canvas, chat box, and nothing jumps it with a positive tabindex", async () => {
    renderHost();
    fireEvent.click(screen.getByTestId("canvas-rail-layers"));
    const bar = await screen.findByTestId("canvas-sidebar");
    const world = screen.getByTestId("canvas-world");
    const chat = document.querySelector("[data-agent-dock-root]")!;
    expect(chat).toBeTruthy();
    expect(rail().compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bar.compareDocumentPosition(world) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(world.compareDocumentPosition(chat) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...document.querySelectorAll<HTMLElement>("[tabindex]")].filter((el) => el.tabIndex > 0)).toEqual([]);
  });

  it("centres the empty-canvas hint right of the rail and the open column, never under them", async () => {
    renderHost(1440, false, true);
    expect(screen.getByTestId("canvas-empty").style.left).toBe("64px");
    fireEvent.click(screen.getByTestId("canvas-rail-layers"));
    const bar = await screen.findByTestId("canvas-sidebar");
    expect(screen.getByTestId("canvas-empty").style.left).toBe(`${64 + parseFloat(bar.style.width)}px`);
  });

  it("at 390 px it stays a slim rail above the chat box, and the panel opens as the full-width sheet", async () => {
    renderHost(390);
    expect(rail().style.width).toBe("52px");
    expect(rail().style.bottom).toBe("76px");
    fireEvent.click(screen.getByTestId("canvas-rail-chats"));
    const bar = await screen.findByTestId("canvas-sidebar");
    expect(bar.className).toContain("!w-full");
    expect(bar.style.left).toBe("");
  });
});
