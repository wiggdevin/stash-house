/**
 * Tray v2 (Maker-B): width, selection, column and query helpers, then the panel itself against a stubbed API:
 * tabs, endless scroll, multi-select and multi-drag, the keyboard resize handle and picks.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { FIXTURES } from "@stash/schema/fixtures";
import { ITEM_KINDS, TRAY_WIDTH, type Board, type ItemSummary } from "@stash/schema";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const router = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn(), prefetch: vi.fn(), forward: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const { CanvasTray } = await import("@/canvas/CanvasTray");
const { TRAY_DRAG_MAX } = await import("@/canvas/CanvasHost");
const { summaryFromItem } = await import("@/canvas/summary");
const { clearPicks, getPicks } = await import("@/maker/picks");
const { dragItems, rangeSelected, toggleSelected } = await import("@/tray/selection");
const { TRAY_WIDTH_KEY, clampTrayWidth, keyWidth, readTrayWidth, trayColumns, writeTrayWidth } = await import("@/tray/width");
const { splitColumns } = await import("@/tray/columns");
const { canvasIdFromPath } = await import("@/tray/canvas-id");
const { nearEnd, trayQuery, TRAY_START } = await import("@/tray/query");
const { NO_FILTERS } = await import("@/favorites/LibraryFilters");

const base = summaryFromItem(FIXTURES.image);
const item = (n: number, extra: Partial<ItemSummary> = {}): ItemSummary => ({ ...base, id: `it_${n}`, title: `Item ${n}`, ...extra });
const board = (id: string, title: string, origin: Board["origin"], itemCount = 3): Board => ({
  id, slug: id, title, description: null, cover: null, origin, parentId: null, isPrivate: false, itemCount, createdAt: null, updatedAt: null,
});

describe("tray helpers", () => {
  it("clamps and steps the width, and survives broken storage", () => {
    expect(clampTrayWidth(10)).toBe(TRAY_WIDTH.min);
    expect(clampTrayWidth(9999)).toBe(TRAY_WIDTH.max);
    expect(clampTrayWidth(Number.NaN)).toBe(TRAY_WIDTH.default);
    expect(keyWidth(360, "ArrowRight", false)).toBe(376);
    expect(keyWidth(360, "ArrowLeft", true)).toBe(296);
    expect(keyWidth(300, "ArrowLeft", true)).toBe(280);
    expect(keyWidth(360, "End", false)).toBe(640);
    expect(keyWidth(360, "a", false)).toBeNull();
    writeTrayWidth(512);
    expect(readTrayWidth()).toBe(512);
    localStorage.setItem(TRAY_WIDTH_KEY, "abc");
    expect(readTrayWidth()).toBe(TRAY_WIDTH.default);
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readTrayWidth()).toBe(TRAY_WIDTH.default);
    spy.mockRestore();
    expect([trayColumns(280), trayColumns(400), trayColumns(640)]).toEqual([2, 3, 4]);
  });

  it("selects beyond the drag cap and drags only complete groups with the pressed tile first", () => {
    expect(TRAY_DRAG_MAX).toBe(24);
    let sel: string[] = [];
    for (let i = 0; i < 30; i++) sel = toggleSelected(sel, `it_${i}`);
    expect(sel).toHaveLength(30);
    expect(rangeSelected([sel[0]!], sel.at(-1)!, sel)).toEqual(sel);
    expect(dragItems(sel, item(1), new Map(sel.map((id, i) => [id, item(i)])))).toEqual([]);
    expect(toggleSelected(["a", "b"], "a")).toEqual(["b"]);
    const order = ["a", "b", "c", "d", "e"];
    expect(rangeSelected(["b"], "d", order)).toEqual(["b", "c", "d"]);
    expect(rangeSelected(["d"], "b", order)).toEqual(["d", "b", "c"]);
    expect(rangeSelected([], "c", order)).toEqual(["c"]);
    const loaded = new Map([1, 2, 3].map((n) => [`it_${n}`, item(n)] as const));
    expect(dragItems(["it_1", "it_2", "it_3"], item(2), loaded).map((s) => s.id)).toEqual(["it_2", "it_1", "it_3"]);
    expect(dragItems(["it_1"], item(5), loaded).map((s) => s.id)).toEqual(["it_5"]);
    expect(dragItems(["it_1", "gone", "it_2"], item(1), loaded)).toEqual([]);
  });

  it("places tiles in the shortest column and never moves placed tiles on append", () => {
    const tall = (n: number) => item(n, { cover: { ...base.cover!, width: 100, height: 300 } });
    const wide = (n: number) => item(n, { cover: { ...base.cover!, width: 300, height: 100 } });
    const first = [tall(1), wide(2), wide(3)];
    const a = splitColumns(first, 2).map((c) => c.map((s) => s.id));
    expect(a).toEqual([["it_1"], ["it_2", "it_3"]]);
    const b = splitColumns([...first, wide(4), wide(5)], 2).map((c) => c.map((s) => s.id));
    expect(b[0]!.slice(0, 1)).toEqual(["it_1"]);
    expect(b[1]!.slice(0, 2)).toEqual(["it_2", "it_3"]);
  });

  it("reads the canvas id from the path and builds each tab's query", () => {
    expect(canvasIdFromPath("/canvas/main")).toBe("main");
    expect(canvasIdFromPath("/canvas/a%20b/x")).toBe("a b");
    expect(canvasIdFromPath("/boards")).toBeNull();
    expect(canvasIdFromPath("/canvas/%E0")).toBeNull();
    expect(trayQuery("x", TRAY_START, { ...NO_FILTERS, kind: "image" })).toEqual({ q: "x", kind: "image" });
    expect(trayQuery("", { tab: "favourites", board: null, kind: null }, NO_FILTERS)).toEqual({ q: "", favorite: "1" });
    expect(trayQuery("", { tab: "made", board: null, kind: null }, NO_FILTERS)).toEqual({ q: "", board: "made" });
    expect(trayQuery("", { tab: "boards", board: null, kind: null }, NO_FILTERS)).toBeNull();
    expect(trayQuery("", { tab: "boards", board: "b1", kind: null }, NO_FILTERS)).toEqual({ q: "", board: "b1" });
    expect(trayQuery("", { tab: "kinds", board: null, kind: "video" }, NO_FILTERS)).toEqual({ q: "", kinds: "video" });
    expect(nearEnd({ scrollTop: 0, clientHeight: 0, scrollHeight: 0 })).toBe(false);
    expect(nearEnd({ scrollTop: 900, clientHeight: 500, scrollHeight: 2000 })).toBe(true);
    expect(nearEnd({ scrollTop: 0, clientHeight: 500, scrollHeight: 2000 })).toBe(false);
  });
});

// ---------- the panel ----------

const PAGE1 = [1, 2, 3].map((n) => item(n));
const PAGE2 = [4, 5].map((n) => item(n));
let urls: URL[];

function stub() {
  urls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://127.0.0.1");
      urls.push(url);
      const p = url.searchParams;
      if (url.pathname === "/api/items") {
        if (p.get("board") === "made") return Response.json({ items: [], pageInfo: { nextCursor: null, total: 0 } });
        if (p.get("cursor") === "c2") return Response.json({ items: PAGE2, pageInfo: { nextCursor: null, total: 5 } });
        return Response.json({ items: PAGE1, pageInfo: { nextCursor: "c2", total: 5 } });
      }
      if (url.pathname === "/api/boards") return Response.json({ boards: [board("motion", "Motion", "library", 40), board("b_mine", "My picks", "user")] });
      if (url.pathname === "/api/favorites") return Response.json({ itemIds: [] });
      if (url.pathname === "/api/facets")
        return Response.json({ total: 5, kinds: [{ kind: "image", count: 4 }, { kind: "video", count: 1 }, { kind: "gif", count: 0 }], sources: [], colors: [], boards: [], made: 0, favorites: 0 });
      return Response.json({ error: "not mocked" }, { status: 404 });
    }),
  );
}
const itemCalls = () => urls.filter((u) => u.pathname === "/api/items").map((u) => u.searchParams);

function renderTray(props: Partial<Parameters<typeof CanvasTray>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const handlers = { onAdd: vi.fn(), onDragStart: vi.fn(), onClose: vi.fn(), onSeen: vi.fn() };
  const ui = (n: ReactNode) => <QueryClientProvider client={client}>{n}</QueryClientProvider>;
  render(ui(<CanvasTray {...handlers} {...props} />));
  return handlers;
}

beforeEach(() => {
  stub();
  localStorage.clear();
  clearPicks("cv1");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CanvasTray v2", () => {
  it("leaves space below the pick and selection controls for a palette caption", async () => {
    const palette = item(6, { kind: "palette", colors: ["#e32c41", "#141414"] });
    vi.stubGlobal("fetch", async () => Response.json({ items: [palette], itemIds: [], pageInfo: { total: 1, nextCursor: null } }));
    renderTray({ canvasId: "cv1" });
    const tile = await screen.findByTestId("canvas-tray-item-it_6");
    expect(tile.querySelector("figcaption")?.textContent).toBe("Item 6");
    const pick = screen.getByTestId("canvas-tray-pick-it_6");
    expect(pick.classList.contains("bottom-9")).toBe(true);
    expect(screen.getByTestId("canvas-tray-select-it_6").classList.contains("bottom-9")).toBe(true);
    fireEvent.click(pick);
    expect(screen.getByTestId("canvas-tray-role-it_6").classList.contains("bottom-9")).toBe(true);
  });

  it("docks at the stored width and resizes from the keyboard", async () => {
    localStorage.setItem(TRAY_WIDTH_KEY, "420");
    renderTray();
    const tray = screen.getByTestId("canvas-tray");
    await waitFor(() => expect(tray.style.width).toBe("420px"));
    const handle = screen.getByRole("separator", { name: "Resize library" });
    expect(handle.getAttribute("aria-valuemin")).toBe("280");
    fireEvent.keyDown(handle, { key: "ArrowRight", shiftKey: true });
    expect(tray.style.width).toBe("484px");
    expect(localStorage.getItem(TRAY_WIDTH_KEY)).toBe("484");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(handle.getAttribute("aria-valuenow")).toBe("280");
    const outer = vi.fn();
    // React stops the event at its root, so a listener above the root (where the canvas host's handler sits in React terms) never sees it.
    document.addEventListener("keydown", outer);
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    document.removeEventListener("keydown", outer);
    expect(outer).not.toHaveBeenCalled();
  });

  it("arrows move focus, only the active tab is a tab stop, Escape closes (#178)", async () => {
    const h = renderTray();
    await screen.findByTestId("canvas-tray-item-it_1");
    const all = screen.getByTestId("canvas-tray-tab-all");
    expect(all.tabIndex).toBe(0);
    expect(screen.getByTestId("canvas-tray-tab-made").tabIndex).toBe(-1);
    const favorites = screen.getByTestId("canvas-tray-tab-favourites");
    fireEvent.keyDown(all, { key: "ArrowRight" });
    expect(document.activeElement).toBe(favorites);
    expect(all.tabIndex).toBe(0);
    fireEvent.click(favorites);
    expect(favorites.tabIndex).toBe(0);
    fireEvent.keyDown(favorites, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(all);
    expect(favorites.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(favorites);
    expect(all.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("canvas-tray").hasAttribute("data-hotkey-boundary")).toBe(true);
    fireEvent.keyDown(screen.getByTestId("canvas-tray-search"), { key: "Escape" });
    expect(h.onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByTestId("canvas-tray-tab-all"), { key: "Escape" });
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("moves focus past Favorites without activating it and removes only Favorites from a combined filter", async () => {
    renderTray();
    await screen.findByTestId("canvas-tray-item-it_1");
    const tab = (id: string) => screen.getByTestId(`canvas-tray-tab-${id}`);
    tab("all").focus();
    fireEvent.keyDown(tab("all"), { key: "ArrowRight" });
    await waitFor(() => expect(document.activeElement === tab("favourites")).toBe(true));
    fireEvent.keyDown(tab("favourites"), { key: "ArrowRight" });
    await waitFor(() => expect(document.activeElement === tab("boards")).toBe(true));
    expect.soft(tab("all").getAttribute("aria-selected")).toBe("true");
    expect.soft(itemCalls().some((p) => p.has("favorite"))).toBe(false);
    fireEvent.click(tab("all"));
    fireEvent.click(tab("favourites"));
    fireEvent.click(tab("boards"));
    fireEvent.click(await screen.findByTestId("canvas-tray-board-b_mine"));
    fireEvent.click(tab("kinds"));
    fireEvent.click(await screen.findByTestId("canvas-tray-kind-image"));
    const latest = () => itemCalls().at(-1)!;
    await waitFor(() => expect(latest().get("kind")).toBe("image"));
    expect(latest().get("favorite")).toBe("1");
    fireEvent.click(tab("favourites"));
    await waitFor(() => expect(latest().has("favorite")).toBe(false));
    expect([latest().get("board"), latest().get("kind")]).toEqual(["b_mine", "image"]);
  });

  it("switches tabs: favourites, made (empty text), boards then a board, kinds then a kind", async () => {
    renderTray();
    await screen.findByTestId("canvas-tray-item-it_1");
    expect(screen.getByTestId("canvas-tray-tab-all").getAttribute("aria-selected")).toBe("true");

    fireEvent.click(screen.getByTestId("canvas-tray-tab-favourites"));
    await waitFor(() => expect(itemCalls().some((p) => p.get("favorite") === "1")).toBe(true));
    expect(screen.queryByTestId("canvas-tray-filter-favorite")).toBeNull();

    fireEvent.click(screen.getByTestId("canvas-tray-tab-made"));
    expect((await screen.findByTestId("canvas-tray-empty")).textContent).toMatch(/^Nothing made yet/);

    fireEvent.click(screen.getByTestId("canvas-tray-tab-boards"));
    fireEvent.click(await screen.findByTestId("canvas-tray-board-b_mine"));
    await waitFor(() => expect(itemCalls().some((p) => p.get("board") === "b_mine")).toBe(true));
    expect(screen.getByRole("heading", { name: "My picks" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to boards" }));
    expect(await screen.findByTestId("canvas-tray-board-motion")).toBeTruthy();

    fireEvent.click(screen.getByTestId("canvas-tray-tab-kinds"));
    expect(await screen.findByTestId("canvas-tray-kind-image")).toBeTruthy();
    for (const kind of ITEM_KINDS) expect(screen.getByTestId(`canvas-tray-kind-${kind}`)).toBeTruthy(); // include zero counts
    fireEvent.click(screen.getByTestId("canvas-tray-kind-video"));
    await waitFor(() => expect(itemCalls().some((p) => p.get("kinds") === "video")).toBe(true));
  });

  it("floats search after the grid, keeps Select all inside it, and follows the phone keyboard", async () => {
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0 });
    vi.stubGlobal("innerHeight", 844);
    vi.stubGlobal("visualViewport", viewport);
    renderTray({ embedded: { width: 390 } });
    await screen.findByTestId("canvas-tray-item-it_1");
    const tray = screen.getByTestId("canvas-tray");
    expect(tray.querySelector("select")).toBeNull();
    expect(screen.queryByTestId("canvas-tray-close")).toBeNull();
    const search = screen.getByRole("search", { name: "Assets" });
    const list = screen.getByTestId("canvas-tray-list");
    expect(list.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(list.classList.contains("pb-20")).toBe(true);
    expect(within(search).getByLabelText("Search the library")).toBeTruthy();
    fireEvent.click(within(search).getByRole("button", { name: "Select all 5" }));
    expect((await screen.findByTestId("canvas-tray-selection")).textContent).toContain("5 selected");
    fireEvent.click(within(search).getByRole("button", { name: "Deselect all" }));
    expect(screen.queryByTestId("canvas-tray-selection")).toBeNull();
    viewport.height = 530;
    act(() => { viewport.dispatchEvent(new Event("resize")); });
    expect(tray.style.marginBottom).toBe("314px");
    viewport.offsetTop = 70;
    act(() => { viewport.dispatchEvent(new Event("scroll")); });
    expect(tray.style.marginBottom).toBe("244px");
  });

  it("loads the next page when the list nears its end", async () => {
    const { onSeen } = renderTray();
    await screen.findByTestId("canvas-tray-item-it_3");
    const list = screen.getByTestId("canvas-tray-list");
    Object.defineProperties(list, { scrollHeight: { value: 2000, configurable: true }, clientHeight: { value: 600, configurable: true } });
    list.scrollTop = 1000;
    fireEvent.scroll(list);
    expect(await screen.findByTestId("canvas-tray-item-it_5")).toBeTruthy();
    expect(itemCalls().filter((p) => p.get("cursor") === "c2")).toHaveLength(1);
    expect(screen.getByTestId("canvas-tray-count").textContent).toBe("5 items");
    expect(onSeen).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ id: "it_5" })]));
  });

  it("multi-selects with Cmd-click, Shift-click and the check button, and drags the selection", async () => {
    const { onDragStart, onAdd } = renderTray();
    const t1 = await screen.findByTestId("canvas-tray-item-it_1");
    fireEvent.click(t1); // a plain click outside select mode selects nothing
    expect(screen.queryByTestId("canvas-tray-selection")).toBeNull();
    fireEvent.click(t1, { metaKey: true });
    fireEvent.click(screen.getByTestId("canvas-tray-item-it_3"), { shiftKey: true });
    expect(within(screen.getByTestId("canvas-tray-selection")).getByText("3 selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Deselect Item 2" }));
    expect(within(screen.getByTestId("canvas-tray-selection")).getByText("2 selected")).toBeTruthy();

    fireEvent.pointerDown(screen.getByTestId("canvas-tray-item-it_3"), { button: 0 });
    expect(onDragStart.mock.calls[0]![0].map((s: ItemSummary) => s.id)).toEqual(["it_3", "it_1"]);
    fireEvent.pointerDown(screen.getByTestId("canvas-tray-item-it_2"), { button: 0 });
    expect(onDragStart.mock.calls[1]![0]).toEqual(expect.objectContaining({ id: "it_2" }));

    fireEvent.click(screen.getByTestId("canvas-tray-selection-add"));
    await screen.findByText("2 added");
    expect(onAdd.mock.calls.map((c) => c[0].id)).toEqual(["it_1", "it_3"]);
    expect(screen.queryByTestId("canvas-tray-selection")).toBeNull();

    fireEvent.click(screen.getByTestId("canvas-tray-select-mode"));
    fireEvent.click(screen.getByTestId("canvas-tray-item-it_2"));
    expect(within(screen.getByTestId("canvas-tray-selection")).getByText("1 selected")).toBeTruthy();
  });

  it("hides picks outside a canvas", async () => {
    renderTray();
    await screen.findByTestId("canvas-tray-item-it_1");
    expect(screen.queryByTestId("canvas-tray-pick-it_1")).toBeNull();
  });

  it("picks items as Component or Background, switches roles and removes them", async () => {
    renderTray({ canvasId: "cv1" });
    await screen.findByTestId("canvas-tray-item-it_1");
    fireEvent.click(screen.getByRole("button", { name: "Pick Item 1 for the agent" }));
    expect(getPicks("cv1")).toEqual([{ itemId: "it_1", role: "component" }]);
    const chip = await screen.findByTestId("canvas-tray-role-it_1");
    expect(chip.textContent).toBe("Component");
    fireEvent.click(chip);
    expect(getPicks("cv1")[0]!.role).toBe("background");

    fireEvent.click(screen.getByTestId("canvas-tray-item-it_2"), { ctrlKey: true });
    fireEvent.click(screen.getByTestId("canvas-tray-item-it_3"), { ctrlKey: true });
    fireEvent.click(screen.getByTestId("canvas-tray-selection-background"));
    expect(getPicks("cv1").map((p) => `${p.itemId}:${p.role}`)).toEqual(["it_1:background", "it_2:background", "it_3:background"]);

    const bar = screen.getByTestId("canvas-tray-picks");
    fireEvent.click(within(bar).getByRole("button", { name: "Item 2: Background; switch role" }));
    expect(getPicks("cv1")[1]!.role).toBe("component");
    fireEvent.click(within(bar).getByRole("button", { name: "Remove Item 3 from picks" }));
    expect(getPicks("cv1")).toHaveLength(2);
    act(() => fireEvent.click(screen.getByTestId("canvas-tray-picks-clear")));
    expect(getPicks("cv1")).toHaveLength(0);
    expect(screen.queryByTestId("canvas-tray-picks")).toBeNull();
  });
});

describe("Select all across pages", () => {
  function pages(next: (params: URLSearchParams) => Response | Promise<Response>) {
    const other = fetch;
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input, "http://localhost");
      if (url.pathname !== "/api/items") return other(input);
      urls.push(url);
      if (url.searchParams.has("cursor")) return next(url.searchParams);
      return Response.json({ items: PAGE1, pageInfo: { nextCursor: "tail", total: 5 } });
    });
  }

  it("keeps query, board, kind, favorites and server order, skipping repeated ids", async () => {
    pages(() => Response.json({ items: [item(3), item(5), item(4)], pageInfo: { nextCursor: null, total: 5 } }));
    const { onAdd } = renderTray();
    const click = async (id: string) => fireEvent.click(await screen.findByTestId("canvas-tray-" + id));
    await click("tab-favourites");
    await click("tab-boards");
    await click("board-b_mine");
    await click("tab-kinds");
    await click("kind-image");
    fireEvent.change(screen.getByTestId("canvas-tray-search"), { target: { value: "sky" } });
    await waitFor(() => expect(itemCalls().at(-1)?.get("q")).toBe("sky"));
    await screen.findByTestId("canvas-tray-item-it_1");
    await click("select-all");
    await screen.findByText("5 selected");
    expect(screen.getByRole("status").textContent).toMatch(/1 repeated ID/);
    expect(Object.fromEntries(itemCalls().at(-1)!)).toMatchObject({ q: "sky", board: "b_mine", kind: "image", favorite: "1", cursor: "tail" });
    await click("selection-add");
    await screen.findByText("5 added");
    expect(onAdd.mock.calls.map(([s]) => s.id)).toEqual(["it_1", "it_2", "it_3", "it_5", "it_4"]);
  });

  it("ignores a late selection page immediately on typing, even before debounce", async () => {
    let release!: (r: Response) => void;
    pages(() => new Promise<Response>((done) => { release = done; }));
    const { onSeen } = renderTray();
    fireEvent.click(await screen.findByRole("button", { name: "Select all 5" }));
    await screen.findByText("Selecting 3 of 5");
    fireEvent.change(screen.getByTestId("canvas-tray-search"), { target: { value: "new" } });
    await act(async () => release(Response.json({ items: PAGE2, pageInfo: { nextCursor: null, total: 5 } })));
    expect(screen.queryByTestId("canvas-tray-selection")).toBeNull();
    expect(onSeen.mock.calls.every(([items]) => items.length === 3)).toBe(true);
    expect((screen.getByTestId("canvas-tray-select-all") as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    ["repeated cursor", "tail", 5],
    ["changed total", null, 6],
    ["short page", null, 5],
  ] as const)("refuses a %s instead of selecting a partial list", async (_, nextCursor, total) => {
    pages(() => Response.json({ items: [item(4)], pageInfo: { nextCursor, total } }));
    renderTray();
    fireEvent.click(await screen.findByRole("button", { name: "Select all 5" }));
    await screen.findByText("Results changed. Select again.");
    expect(screen.queryByTestId("canvas-tray-selection")).toBeNull();
  });
});
