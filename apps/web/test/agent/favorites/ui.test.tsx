import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Board } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyText, itemsQueryFor, parseSearchParams, searchHref } from "@/app/(library)/(browse)/search/search-query";
import { SearchFilters } from "@/app/(library)/(browse)/search/SearchFilters";
import { CanvasTray } from "@/canvas/CanvasTray";
import { summaryFromItem } from "@/canvas/summary";
import { FavoriteButton } from "@/favorites/FavoriteButton";
import { isFavoriteListQuery } from "@/favorites/useFavorites";

const router = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn(), prefetch: vi.fn(), forward: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const image = summaryFromItem(FIXTURES.image);
const board = (id: string, title: string, origin: Board["origin"]): Board => ({ id, slug: id, title, description: null, cover: null, origin, parentId: null, isPrivate: false, itemCount: 1, createdAt: null, updatedAt: null });
const BOARDS = [board("motion", "Motion", "library"), board("b_mine", "My picks", "user")];
const wrap = (children: ReactNode, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) => ({ client, ui: <QueryClientProvider client={client}>{children}</QueryClientProvider> });
function stubFetch(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; method: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => { const raw = String(input); calls.push({ url: raw, method: init?.method ?? "GET" }); return handler(new URL(raw, "http://127.0.0.1"), init); }));
  return calls;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("FavoriteButton", () => {
  it("optimistically toggles, rolls back on 500, serialises clicks, invalidates favorite lists, and survives GET errors", async () => {
    let release!: () => void; const gate = new Promise<void>((r) => (release = r));
    const calls = stubFetch(async (url, init) => url.pathname === "/api/favorites" ? Response.json({ itemIds: [] }) : init?.method === "PUT" ? (await gate, Response.json({ error: "disk full" }, { status: 500 })) : Response.json({ error: "not mocked" }, { status: 404 }));
    render(wrap(<FavoriteButton itemId="u_1" itemTitle="Blue sky" compact />).ui);
    const btn = screen.getByTestId("favorite-u_1");
    expect(btn.getAttribute("aria-label")).toContain("Blue sky");
    await waitFor(() => expect(calls.some((c) => c.url === "/api/favorites")).toBe(true));
    fireEvent.click(btn);
    await waitFor(() => expect(btn.getAttribute("aria-pressed")).toBe("true"));
    expect(calls.find((c) => c.method === "PUT")?.url).toBe("/api/favorites/u_1");
    await act(async () => release());
    await waitFor(() => expect(btn.getAttribute("aria-pressed")).toBe("false"));
    cleanup();

    let on = false, releaseOrder!: () => void; const orderGate = new Promise<void>((r) => (releaseOrder = r)), writes: string[] = [];
    stubFetch(async (_, init) => { const m = init?.method ?? "GET"; if (m === "GET") return Response.json({ itemIds: on ? ["u_1"] : [] }); writes.push(m); if (m === "PUT") await orderGate; on = m === "PUT"; return Response.json({ itemId: "u_1", favorite: on }); });
    const { ui, client } = wrap(<FavoriteButton itemId="u_1" />); render(ui);
    const b2 = screen.getByTestId("favorite-u_1");
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    fireEvent.click(b2); await waitFor(() => expect(b2.getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(b2); await waitFor(() => expect(b2.getAttribute("aria-pressed")).toBe("false"));
    await new Promise((r) => setTimeout(r, 20)); expect(writes).toEqual(["PUT"]);
    await act(async () => releaseOrder());
    await waitFor(() => expect(writes).toEqual(["PUT", "DELETE"]));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect([on, b2.getAttribute("aria-pressed")]).toEqual([false, "false"]);
    cleanup();

    on = true;
    const c2 = stubFetch((url, init) => url.pathname === "/api/favorites" ? Response.json({ itemIds: on ? ["u_1"] : [] }) : init?.method === "DELETE" ? ((on = false), Response.json({ itemId: "u_1", favorite: false })) : Response.json({ error: "not mocked" }, { status: 404 }));
    const w2 = wrap(<FavoriteButton itemId="u_1" compact />), inv = vi.spyOn(w2.client, "invalidateQueries");
    render(w2.ui);
    const b3 = screen.getByTestId("favorite-u_1");
    await waitFor(() => expect(b3.getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(b3);
    await waitFor(() => expect(c2.some((c) => c.method === "DELETE" && c.url === "/api/favorites/u_1")).toBe(true));
    await waitFor(() => expect(inv).toHaveBeenCalledWith({ predicate: isFavoriteListQuery }));
    expect([isFavoriteListQuery({ queryKey: ["items", { favorite: "1", q: "x" }] }), isFavoriteListQuery({ queryKey: ["canvas-tray", { q: "", favorite: "1" }] }), isFavoriteListQuery({ queryKey: ["items", { q: "x" }] }), isFavoriteListQuery({ queryKey: ["favorites"] })]).toEqual([true, true, false, false]);
    cleanup();

    stubFetch(() => Response.json({ error: "nope" }, { status: 500 }));
    render(wrap(<FavoriteButton itemId="u_2" />).ui);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("favorite-u_2").getAttribute("aria-pressed")).toBe("false");
  });
});

describe("canvas tray & search page filters", () => {
  it("filters tray by favourite/board/kind, clears, blocks drag on star, and handles empty favourites", async () => {
    const onDragStart = vi.fn(); let emptyFavs = false;
    const calls = stubFetch((url) => url.pathname === "/api/items" ? Response.json(emptyFavs && url.searchParams.get("favorite") === "1" ? { items: [], pageInfo: { nextCursor: null, total: 0 } } : { items: [image], pageInfo: { nextCursor: null, total: 1 } }) : url.pathname === "/api/boards" ? Response.json({ boards: BOARDS }) : url.pathname === "/api/favorites" ? Response.json({ itemIds: [image.id] }) : Response.json({ error: "not mocked" }, { status: 404 }));
    render(wrap(<CanvasTray onAdd={vi.fn()} onDragStart={onDragStart} onClose={vi.fn()} onSeen={vi.fn()} />).ui);
    const itemUrls = () => calls.filter((c) => c.url.startsWith("/api/items?")).map((c) => new URL(c.url, "http://x").searchParams);
    await screen.findByTestId(`canvas-tray-add-${image.id}`);
    const starBtn = screen.getByTestId(`favorite-${image.id}`);
    await waitFor(() => expect(starBtn.getAttribute("aria-pressed")).toBe("true"));
    fireEvent.pointerDown(starBtn, { button: 0 });
    expect([onDragStart.mock.calls.length, screen.queryByRole("combobox")]).toEqual([0, null]);
    for (const name of ["Favourites", "Boards", "Kind"]) expect(screen.getByRole("tab", { name })).toBeTruthy();

    fireEvent.click(screen.getByTestId("canvas-tray-tab-favourites"));
    await waitFor(() => expect(itemUrls().some((p) => p.get("favorite") === "1")).toBe(true));
    fireEvent.click(screen.getByTestId("canvas-tray-tab-boards"));
    fireEvent.click(await screen.findByTestId("canvas-tray-board-b_mine"));
    await waitFor(() => expect(itemUrls().some((p) => p.get("board") === "b_mine" && p.get("favorite") === "1")).toBe(true));
    fireEvent.click(screen.getByTestId("canvas-tray-tab-kinds"));
    fireEvent.click(await screen.findByTestId("canvas-tray-kind-image"));
    await waitFor(() => expect(itemUrls().some((p) => p.get("kind") === "image" && p.get("board") === "b_mine" && p.get("favorite") === "1")).toBe(true));

    const before = itemUrls().length;
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByTestId("canvas-tray-tab-all").getAttribute("aria-selected")).toBe("true");
    for (const p of itemUrls().slice(before)) expect([p.get("favorite"), p.get("board"), p.get("kind")]).toEqual([null, null, null]);

    cleanup(); emptyFavs = true;
    render(wrap(<CanvasTray onAdd={vi.fn()} onDragStart={vi.fn()} onClose={vi.fn()} onSeen={vi.fn()} />).ui);
    await screen.findByTestId(`canvas-tray-item-${image.id}`);
    fireEvent.click(screen.getByTestId("canvas-tray-tab-favourites"));
    expect((await screen.findByTestId("canvas-tray-empty")).textContent).toBe("No favourites yet");
  });

  it("parses/serialises search URL state and pushes filter changes while keeping q", () => {
    const state = parseSearchParams({ q: [" neon ", "x"], favorite: "1", board: "motion", kind: "image" });
    expect([state, searchHref(state), itemsQueryFor(state)]).toEqual([{ q: "neon", filters: { favorite: true, board: "motion", kind: "image" } }, "/search?q=neon&favorite=1&board=motion&kind=image", { q: "neon", kind: "image", board: "motion", favorite: "1", limit: 60 }]);
    const bad = parseSearchParams({ favorite: "yes", kind: "not-a-kind", board: " " });
    expect([bad.filters, searchHref(bad)]).toEqual([{ favorite: false, board: null, kind: null }, "/search"]);
    expect([emptyText({ q: "", filters: { favorite: true, board: null, kind: null } }), emptyText({ q: "x", filters: { favorite: true, board: null, kind: null } })]).toEqual([expect.stringMatching(/No favourites yet/), "No results for “x”."]);

    const { rerender } = render(wrap(<SearchFilters q="neon" filters={{ favorite: false, board: null, kind: null }} boards={BOARDS} />).ui);
    fireEvent.click(screen.getByTestId("search-filter-favorite")); expect(router.push).toHaveBeenLastCalledWith("/search?q=neon&favorite=1", { scroll: false });
    rerender(wrap(<SearchFilters q="neon" filters={{ favorite: true, board: null, kind: null }} boards={BOARDS} />).ui);
    fireEvent.change(screen.getByTestId("search-filter-board"), { target: { value: "motion" } }); expect(router.push).toHaveBeenLastCalledWith("/search?q=neon&favorite=1&board=motion", { scroll: false });
    rerender(wrap(<SearchFilters q="neon" filters={{ favorite: true, board: "motion", kind: null }} boards={BOARDS} />).ui);
    fireEvent.change(screen.getByTestId("search-filter-kind"), { target: { value: "font-family" } }); expect(router.push).toHaveBeenLastCalledWith("/search?q=neon&favorite=1&board=motion&kind=font-family", { scroll: false });
    fireEvent.click(screen.getByTestId("search-filter-clear")); expect(router.push).toHaveBeenLastCalledWith("/search?q=neon", { scroll: false });
    rerender(wrap(<SearchFilters q="neon" filters={{ favorite: true, board: "motion", kind: "image" }} extra={{ type: "logo" }} boards={BOARDS} />).ui);
    fireEvent.change(screen.getByTestId("search-filter-kind"), { target: { value: "video" } }); expect(router.push).toHaveBeenLastCalledWith("/search?q=neon&favorite=1&board=motion&kind=video&type=logo", { scroll: false });
    fireEvent.click(screen.getByTestId("search-filter-clear")); expect(router.push).toHaveBeenLastCalledWith("/search?q=neon", { scroll: false });
    rerender(wrap(<SearchFilters q="" filters={{ favorite: false, board: "gone", kind: null }} boards={BOARDS} />).ui);
    expect((screen.getByTestId("search-filter-board") as HTMLSelectElement).value).toBe("gone");
  });
});
