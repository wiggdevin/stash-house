import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { FIXTURES } from "@stash/schema/fixtures";
import { ITEM_KINDS, TRAY_WIDTH, type Board, type ItemSummary } from "@stash/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const router = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn(), prefetch: vi.fn(), forward: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const { CanvasTray } = await import("@/canvas/CanvasTray");
const { TRAY_DRAG_MAX } = await import("@/canvas/CanvasHost");
const { summaryFromItem } = await import("@/canvas/summary");
const { addPick, clearPicks, getPicks } = await import("@/maker/picks");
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
const PAGE1 = [1, 2, 3].map((n) => item(n)), PAGE2 = [4, 5].map((n) => item(n));
let urls: URL[];
const itemCalls = () => urls.filter((u) => u.pathname === "/api/items").map((u) => u.searchParams);

function stub() {
  urls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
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
    if (url.pathname === "/api/facets") return Response.json({ total: 5, kinds: [{ kind: "image", count: 4 }, { kind: "video", count: 1 }, { kind: "gif", count: 0 }], sources: [], colors: [], boards: [], made: 0, favorites: 0 });
    return Response.json({ error: "not mocked" }, { status: 404 });
  }));
}
function renderTray(props: Partial<Parameters<typeof CanvasTray>[0]> = {}) {
  const handlers = { onAdd: vi.fn(), onDragStart: vi.fn(), onClose: vi.fn(), onSeen: vi.fn() };
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CanvasTray {...handlers} {...props} /></QueryClientProvider>);
  return handlers;
}

beforeEach(() => { stub(); localStorage.clear(); clearPicks("cv1"); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("tray helpers & CanvasTray v2", () => {
  it("validates width/storage, selection/drag cap, columns, path parsing, and queries", () => {
    expect([clampTrayWidth(10), clampTrayWidth(9999), clampTrayWidth(Number.NaN), keyWidth(360, "ArrowRight", false), keyWidth(360, "ArrowLeft", true), keyWidth(300, "ArrowLeft", true), keyWidth(360, "End", false), keyWidth(360, "a", false)])
      .toEqual([TRAY_WIDTH.min, TRAY_WIDTH.max, TRAY_WIDTH.default, 376, 296, 280, 640, null]);
    writeTrayWidth(512);
    expect(readTrayWidth()).toBe(512);
    localStorage.setItem(TRAY_WIDTH_KEY, "abc");
    expect(readTrayWidth()).toBe(TRAY_WIDTH.default);
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    expect([readTrayWidth(), trayColumns(280), trayColumns(400), trayColumns(640)]).toEqual([TRAY_WIDTH.default, 2, 3, 4]);
    spy.mockRestore();

    let sel: string[] = [];
    for (let i = 0; i < 30; i++) sel = toggleSelected(sel, `it_${i}`);
    expect([TRAY_DRAG_MAX, sel.length, rangeSelected([sel[0]!], sel.at(-1)!, sel).length, dragItems(sel, item(1), new Map(sel.map((id, i) => [id, item(i)])))]).toEqual([24, 30, 30, []]);
    const order = ["a", "b", "c", "d", "e"], loaded = new Map([1, 2, 3].map((n) => [`it_${n}`, item(n)] as const));
    expect([toggleSelected(["a", "b"], "a"), rangeSelected(["b"], "d", order), rangeSelected(["d"], "b", order), rangeSelected([], "c", order), dragItems(["it_1", "it_2", "it_3"], item(2), loaded).map((s) => s.id), dragItems(["it_1"], item(5), loaded).map((s) => s.id), dragItems(["it_1", "gone", "it_2"], item(1), loaded)])
      .toEqual([["b"], ["b", "c", "d"], ["d", "b", "c"], ["c"], ["it_2", "it_1", "it_3"], ["it_5"], []]);

    const tall = (n: number) => item(n, { cover: { ...base.cover!, width: 100, height: 300 } }), wide = (n: number) => item(n, { cover: { ...base.cover!, width: 300, height: 100 } });
    const first = [tall(1), wide(2), wide(3)], app = splitColumns([...first, wide(4), wide(5)], 2).map((c) => c.map((s) => s.id));
    expect([splitColumns(first, 2).map((c) => c.map((s) => s.id)), app[0]!.slice(0, 1), app[1]!.slice(0, 2)]).toEqual([[["it_1"], ["it_2", "it_3"]], ["it_1"], ["it_2", "it_3"]]);

    expect([canvasIdFromPath("/canvas/main"), canvasIdFromPath("/canvas/a%20b/x"), canvasIdFromPath("/boards"), canvasIdFromPath("/canvas/%E0")]).toEqual(["main", "a b", null, null]);
    expect([
      trayQuery("x", TRAY_START, { ...NO_FILTERS, kind: "image" }), trayQuery("", { tab: "favourites", board: null, kind: null }, NO_FILTERS),
      trayQuery("", { tab: "made", board: null, kind: null }, NO_FILTERS), trayQuery("", { tab: "boards", board: null, kind: null }, NO_FILTERS),
      trayQuery("", { tab: "boards", board: "b1", kind: null }, NO_FILTERS), trayQuery("", { tab: "kinds", board: null, kind: "video" }, NO_FILTERS),
      nearEnd({ scrollTop: 0, clientHeight: 0, scrollHeight: 0 }), nearEnd({ scrollTop: 900, clientHeight: 500, scrollHeight: 2000 }), nearEnd({ scrollTop: 0, clientHeight: 500, scrollHeight: 2000 }),
    ]).toEqual([{ q: "x", kind: "image" }, { q: "", favorite: "1" }, { q: "", board: "made" }, null, { q: "", board: "b1" }, { q: "", kinds: "video" }, false, true, false]);
  });

  it("docks, resizes via keyboard, leaves room for palette captions, and navigates tabs/filters/Escape", async () => {
    localStorage.setItem(TRAY_WIDTH_KEY, "420");
    renderTray();
    const tray = screen.getByTestId("canvas-tray");
    await waitFor(() => expect(tray.style.width).toBe("420px"));
    const handle = screen.getByRole("separator", { name: "Resize library" });
    fireEvent.keyDown(handle, { key: "ArrowRight", shiftKey: true });
    expect([tray.style.width, localStorage.getItem(TRAY_WIDTH_KEY)]).toEqual(["484px", "484"]);
    fireEvent.keyDown(handle, { key: "Home" });
    expect(handle.getAttribute("aria-valuenow")).toBe("280");
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    document.removeEventListener("keydown", outer);
    expect(outer).not.toHaveBeenCalled();
    cleanup();

    vi.stubGlobal("fetch", async () => Response.json({ items: [item(6, { kind: "palette", colors: ["#e32c41", "#141414"] })], itemIds: [], pageInfo: { total: 1, nextCursor: null } }));
    renderTray({ canvasId: "cv1" });
    const tile = await screen.findByTestId("canvas-tray-item-it_6");
    const pick = screen.getByTestId("canvas-tray-pick-it_6");
    expect([tile.querySelector("figcaption")?.textContent, pick.classList.contains("bottom-9"), screen.getByTestId("canvas-tray-select-it_6").classList.contains("bottom-9")]).toEqual(["Item 6", true, true]);
    fireEvent.click(pick);
    expect(screen.getByTestId("canvas-tray-role-it_6").classList.contains("bottom-9")).toBe(true);
    cleanup();

    stub();
    const h = renderTray();
    await screen.findByTestId("canvas-tray-item-it_1");
    const star = screen.getByTestId("favorite-it_1"), select = screen.getByTestId("canvas-tray-select-it_1");
    expect([star.getAttribute("aria-label"), ...[star, select].map((b) => [b.classList.contains("actionable:hover:bg-transparent"), b.classList.contains("actionable:hover:bg-gray-800")])]).toEqual(["Add to favourites · Item 1", [true, false], [true, false]]);
    const tab = (id: string) => screen.getByTestId(`canvas-tray-tab-${id}`);
    expect([tab("all").tabIndex, tab("made").tabIndex, screen.getByTestId("canvas-tray").hasAttribute("data-hotkey-boundary")]).toEqual([0, -1, true]);
    tab("all").focus();
    fireEvent.keyDown(tab("all"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(tab("favourites"));
    fireEvent.keyDown(tab("favourites"), { key: "ArrowRight" });
    expect([document.activeElement === tab("boards"), tab("all").getAttribute("aria-selected"), itemCalls().some((p) => p.has("favorite"))]).toEqual([true, "true", false]);
    fireEvent.click(tab("favourites"));
    await waitFor(() => expect(itemCalls().some((p) => p.get("favorite") === "1")).toBe(true));
    fireEvent.click(tab("boards"));
    fireEvent.click(await screen.findByTestId("canvas-tray-board-b_mine"));
    await waitFor(() => expect(itemCalls().some((p) => p.get("board") === "b_mine")).toBe(true));
    expect(screen.getByRole("heading", { name: "My picks" })).toBeTruthy();
    fireEvent.click(tab("kinds"));
    await screen.findByTestId("canvas-tray-kind-image");
    for (const kind of ITEM_KINDS) expect(screen.getByTestId(`canvas-tray-kind-${kind}`)).toBeTruthy();
    fireEvent.click(screen.getByTestId("canvas-tray-kind-image"));
    const latest = () => itemCalls().at(-1)!;
    await waitFor(() => expect([latest().get("kind"), latest().get("favorite")]).toEqual(["image", "1"]));
    expect(tab("favourites").getAttribute("aria-description")).toBe("Remove Favourites filter");
    fireEvent.click(tab("favourites"));
    await waitFor(() => expect([latest().has("favorite"), latest().get("board"), latest().get("kind")]).toEqual([false, "b_mine", "image"]));
    fireEvent.click(tab("made"));
    expect((await screen.findByTestId("canvas-tray-empty")).textContent).toBe("Nothing made yet.");
    fireEvent.keyDown(screen.getByTestId("canvas-tray-search"), { key: "Escape" });
    expect(h.onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(tab("all"), { key: "Escape" });
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("handles embedded phone layout, infinite scroll, multi-select, drag, add, and canvas picks", async () => {
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0 });
    vi.stubGlobal("innerHeight", 844);
    vi.stubGlobal("visualViewport", viewport);
    renderTray({ embedded: { width: 390 } });
    await screen.findByTestId("canvas-tray-item-it_1");
    const tray = screen.getByTestId("canvas-tray"), search = screen.getByRole("search", { name: "Assets" }), list = screen.getByTestId("canvas-tray-list");
    expect([tray.querySelector("select"), screen.queryByTestId("canvas-tray-close"), list.classList.contains("pb-20"), !!(list.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING)]).toEqual([null, null, true, true]);
    const all = within(search).getByRole("button", { name: "Select all 5" });
    fireEvent.pointerMove(all, { pointerType: "mouse" });
    expect((await screen.findByRole("tooltip")).textContent).toBe("Select all 5");
    expect([all.textContent, all.getAttribute("aria-pressed")]).toEqual(["", "false"]);
    fireEvent.click(all);
    expect((await screen.findByTestId("canvas-tray-selection")).textContent).toContain("5 selected");
    expect([document.contains(all), all.getAttribute("aria-pressed")]).toEqual([true, "true"]);
    fireEvent.click(within(search).getByRole("button", { name: "Deselect all" }));
    expect(screen.queryByTestId("canvas-tray-selection")).toBeNull();
    viewport.height = 530; act(() => { viewport.dispatchEvent(new Event("resize")); });
    expect(tray.style.marginBottom).toBe("314px");
    viewport.offsetTop = 70; act(() => { viewport.dispatchEvent(new Event("scroll")); });
    expect(tray.style.marginBottom).toBe("244px");
    cleanup();
    urls.length = 0;

    const { onSeen, onDragStart, onAdd } = renderTray();
    const t1 = await screen.findByTestId("canvas-tray-item-it_1");
    expect(screen.queryByTestId("canvas-tray-pick-it_1")).toBeNull();
    const l2 = screen.getByTestId("canvas-tray-list");
    Object.defineProperties(l2, { scrollHeight: { value: 2000, configurable: true }, clientHeight: { value: 600, configurable: true } });
    l2.scrollTop = 1000;
    fireEvent.scroll(l2);
    expect(await screen.findByTestId("canvas-tray-item-it_5")).toBeTruthy();
    expect([itemCalls().filter((p) => p.get("cursor") === "c2").length, screen.getByTestId("canvas-tray-count").textContent]).toEqual([1, "5 items"]);
    expect(onSeen).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ id: "it_5" })]));

    fireEvent.click(t1);
    expect(screen.queryByTestId("canvas-tray-selection")).toBeNull();
    fireEvent.click(t1, { metaKey: true });
    fireEvent.click(screen.getByTestId("canvas-tray-item-it_3"), { shiftKey: true });
    const on = screen.getByRole("button", { name: "Deselect Item 2" }), tile2 = screen.getByTestId("canvas-tray-item-it_2");
    expect([on.getAttribute("aria-pressed"), on.classList.contains("bg-pressed"), tile2.querySelectorAll(".ring-white").length, tile2.className.includes("outline")]).toEqual(["true", false, 1, false]);
    fireEvent.click(on);
    fireEvent.pointerDown(screen.getByTestId("canvas-tray-item-it_3"), { button: 0 });
    expect(onDragStart.mock.calls[0]![0].map((s: ItemSummary) => s.id)).toEqual(["it_3", "it_1"]);
    fireEvent.pointerDown(screen.getByTestId("canvas-tray-item-it_2"), { button: 0 });
    expect(onDragStart.mock.calls[1]![0]).toMatchObject({ id: "it_2" });
    fireEvent.click(screen.getByTestId("canvas-tray-selection-add"));
    await screen.findByText("2 added");
    expect(onAdd.mock.calls.map((c) => c[0].id)).toEqual(["it_1", "it_3"]);
    fireEvent.click(screen.getByTestId("canvas-tray-select-mode"));
    fireEvent.click(screen.getByTestId("canvas-tray-item-it_2"));
    expect(within(screen.getByTestId("canvas-tray-selection")).getByText("1 selected")).toBeTruthy();
    cleanup();

    renderTray({ canvasId: "cv1" });
    await screen.findByTestId("canvas-tray-item-it_1");
    fireEvent.click(screen.getByRole("button", { name: "Pick Item 1 for the agent" }));
    expect(getPicks("cv1")).toEqual([{ itemId: "it_1", role: "component" }]);
    fireEvent.click(await screen.findByTestId("canvas-tray-role-it_1"));
    fireEvent.click(screen.getByTestId("canvas-tray-item-it_2"), { ctrlKey: true });
    fireEvent.click(screen.getByTestId("canvas-tray-item-it_3"), { ctrlKey: true });
    fireEvent.click(screen.getByTestId("canvas-tray-selection-background"));
    const bar = screen.getByTestId("canvas-tray-picks");
    fireEvent.click(within(bar).getByRole("button", { name: "Item 2: Background; switch role" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Remove Item 3 from picks" }));
    expect(getPicks("cv1").map((p) => `${p.itemId}:${p.role}`)).toEqual(["it_1:background", "it_2:component"]);
    act(() => fireEvent.click(screen.getByTestId("canvas-tray-picks-clear")));
    expect(getPicks("cv1")).toHaveLength(0);
  });
});

describe("failures and unloaded picks", () => {
  const failFirst = (path: string) => {
    const real = fetch;
    let failed = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (failed || new URL(String(input), "http://127.0.0.1").pathname !== path) return real(input);
      failed = true;
      return Response.json({ error: "boom" }, { status: 500 });
    }));
  };

  it("reports a failed library and loads it again", async () => {
    failFirst("/api/items");
    renderTray();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The library did not load.");
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await screen.findByTestId("canvas-tray-item-it_1");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reports failed boards instead of an empty list and loads them again", async () => {
    failFirst("/api/boards");
    renderTray();
    fireEvent.click(screen.getByTestId("canvas-tray-tab-boards"));
    const alert = await screen.findByRole("alert");
    expect(screen.queryByTestId("canvas-tray-boards-empty")).toBeNull();
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("canvas-tray-board-b_mine")).toBeTruthy();
  });

  it("names picks that no loaded page holds, and asks only for those", async () => {
    const real = fetch, asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const id = /\/api\/items\/(\w+)$/.exec(String(input))?.[1];
      if (!id) return real(input);
      asked[asked.length] = id;
      return Response.json({ item: { ...FIXTURES.image, id, title: "Red chair" } });
    }));
    addPick("cv1", { itemId: "far_away", role: "component" });
    addPick("cv1", { itemId: "it_1", role: "component" });
    renderTray({ canvasId: "cv1" });
    expect(await screen.findByRole("button", { name: "Remove Red chair from picks" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove Item 1 from picks" })).toBeTruthy();
    expect(screen.getByTestId("canvas-tray-picks").textContent).not.toContain("far_away");
    expect(asked).toEqual(["far_away"]);
    // A search that is still loading keeps the title.
    const loaded = fetch, searched = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => String(input).includes("q=red") ? searched() : loaded(input)));
    fireEvent.change(screen.getByTestId("canvas-tray-search"), { target: { value: "red" } });
    await waitFor(() => expect(searched).toHaveBeenCalled());
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(screen.getByRole("button", { name: "Remove Red chair from picks" })).toBeTruthy();
  });
});

describe("Select all across pages", () => {
  const pages = (next: (params: URLSearchParams) => Response | Promise<Response>) => {
    const other = fetch;
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input, "http://localhost");
      if (url.pathname !== "/api/items") return other(input);
      urls.push(url);
      return url.searchParams.has("cursor") ? next(url.searchParams) : Response.json({ items: PAGE1, pageInfo: { nextCursor: "tail", total: 5 } });
    });
  };

  it("keeps filters/order skipping duplicates, and ignores late pages after typing", async () => {
    pages(() => Response.json({ items: [item(3), item(5), item(4)], pageInfo: { nextCursor: null, total: 5 } }));
    const { onAdd } = renderTray();
    const click = async (id: string) => fireEvent.click(await screen.findByTestId("canvas-tray-" + id));
    for (const id of ["tab-favourites", "tab-boards", "board-b_mine", "tab-kinds", "kind-image"]) await click(id);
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
    cleanup();

    let release!: (r: Response) => void;
    pages(() => new Promise<Response>((done) => { release = done; }));
    const { onSeen } = renderTray();
    fireEvent.click(await screen.findByRole("button", { name: "Select all 5" }));
    await screen.findByText("Selecting 3 of 5");
    fireEvent.change(screen.getByTestId("canvas-tray-search"), { target: { value: "new" } });
    await act(async () => release(Response.json({ items: PAGE2, pageInfo: { nextCursor: null, total: 5 } })));
    expect([screen.queryByTestId("canvas-tray-selection"), onSeen.mock.calls.every(([items]) => items.length === 3), (screen.getByTestId("canvas-tray-select-all") as HTMLButtonElement).disabled]).toEqual([null, true, true]);
  });

  it.each([["repeated cursor", "tail", 5], ["changed total", null, 6], ["short page", null, 5]] as const)("refuses a %s", async (_, nextCursor, total) => {
    pages(() => Response.json({ items: [item(4)], pageInfo: { nextCursor, total } }));
    renderTray();
    fireEvent.click(await screen.findByRole("button", { name: "Select all 5" }));
    await screen.findByText("Results changed. Select again.");
    expect(screen.queryByTestId("canvas-tray-selection")).toBeNull();
  });
});
