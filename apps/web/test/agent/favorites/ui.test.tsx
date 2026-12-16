/**
 * Favourites UI (Agent-C): the star's optimistic toggle with rollback, the canvas tray filters and the search page
 * filters. fetch is stubbed; ids come from the schema fixtures (no library data needed here).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FIXTURES } from "@stash/schema/fixtures";
import type { Board } from "@stash/schema";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasTray } from "@/canvas/CanvasTray";
import { summaryFromItem } from "@/canvas/summary";
import { FavoriteButton } from "@/favorites/FavoriteButton";
import { isFavoriteListQuery } from "@/favorites/useFavorites";
import { SearchFilters } from "@/app/(library)/(browse)/search/SearchFilters";
import { emptyText, itemsQueryFor, parseSearchParams, searchHref } from "@/app/(library)/(browse)/search/search-query";

const router = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn(), prefetch: vi.fn(), forward: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const image = summaryFromItem(FIXTURES.image);
const board = (id: string, title: string, origin: Board["origin"]): Board => ({
  id, slug: id, title, description: null, cover: null, origin, parentId: null, isPrivate: false, itemCount: 1, createdAt: null, updatedAt: null,
});
const BOARDS = [board("motion", "Motion", "library"), board("b_mine", "My picks", "user")];

function wrap(children: ReactNode, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return { client, ui: <QueryClientProvider client={client}>{children}</QueryClientProvider> };
}

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;
function stubFetch(handler: Handler) {
  const calls: { url: string; method: string }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = String(input);
      calls.push({ url: raw, method: init?.method ?? "GET" });
      return handler(new URL(raw, "http://127.0.0.1"), init);
    }),
  );
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("FavoriteButton", () => {
  it("names the item in a compact favourite action", () => {
    stubFetch(() => Response.json({ itemIds: [] }));
    render(wrap(<FavoriteButton itemId="u_1" itemTitle="Blue sky" compact />).ui);
    expect(screen.getByTestId("favorite-u_1").getAttribute("aria-label")).toContain("Blue sky");
  });
  it("toggles on at once, then rolls back when the PUT answers 500", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const calls = stubFetch(async (url, init) => {
      if (url.pathname === "/api/favorites") return Response.json({ itemIds: [] });
      if (init?.method === "PUT") {
        await gate;
        return Response.json({ error: "disk full" }, { status: 500 });
      }
      return Response.json({ error: "not mocked" }, { status: 404 });
    });
    const { ui } = wrap(<FavoriteButton itemId="u_1" />);
    render(ui);
    const btn = screen.getByTestId("favorite-u_1");
    await waitFor(() => expect(calls.some((c) => c.url === "/api/favorites")).toBe(true));
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(btn.getAttribute("aria-label")).toBe("Add to favourites");
    fireEvent.click(btn);
    // Optimistic: on while the PUT is still held back.
    await waitFor(() => expect(btn.getAttribute("aria-pressed")).toBe("true"));
    expect(btn.getAttribute("aria-label")).toBe("Remove from favourites");
    expect(calls.find((c) => c.method === "PUT")?.url).toBe("/api/favorites/u_1");
    await act(async () => release());
    await waitFor(() => expect(btn.getAttribute("aria-pressed")).toBe("false"));
  });

  it("clears a favourite with DELETE and invalidates favourites-only lists", async () => {
    let on = true;
    const calls = stubFetch((url, init) => {
      if (url.pathname === "/api/favorites") return Response.json({ itemIds: on ? ["u_1"] : [] });
      if (init?.method === "DELETE") {
        on = false;
        return Response.json({ itemId: "u_1", favorite: false });
      }
      return Response.json({ error: "not mocked" }, { status: 404 });
    });
    const { ui, client } = wrap(<FavoriteButton itemId="u_1" compact />);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    render(ui);
    const btn = screen.getByTestId("favorite-u_1");
    await waitFor(() => expect(btn.getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(btn);
    await waitFor(() => expect(btn.getAttribute("aria-pressed")).toBe("false"));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/favorites/u_1")).toBe(true));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ predicate: isFavoriteListQuery }));
    expect(btn.getAttribute("aria-pressed")).toBe("false");
  });

  it("marks only favourites-only list queries for invalidation", () => {
    expect(isFavoriteListQuery({ queryKey: ["items", { favorite: "1", q: "x" }] })).toBe(true);
    expect(isFavoriteListQuery({ queryKey: ["canvas-tray", { q: "", favorite: "1" }] })).toBe(true);
    expect(isFavoriteListQuery({ queryKey: ["items", { q: "x" }] })).toBe(false);
    expect(isFavoriteListQuery({ queryKey: ["favorites"] })).toBe(false);
  });

  it("shows off and stays usable when GET /api/favorites fails", async () => {
    stubFetch(() => Response.json({ error: "nope" }, { status: 500 }));
    const { ui } = wrap(<FavoriteButton itemId="u_2" />);
    render(ui);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("favorite-u_2").getAttribute("aria-pressed")).toBe("false");
  });
});

describe("canvas tray filters", () => {
  function renderTray() {
    const calls = stubFetch((url) => {
      if (url.pathname === "/api/items") return Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } });
      if (url.pathname === "/api/boards") return Response.json({ boards: BOARDS });
      if (url.pathname === "/api/favorites") return Response.json({ itemIds: [image.id] });
      return Response.json({ error: "not mocked" }, { status: 404 });
    });
    const { ui } = wrap(<CanvasTray onAdd={vi.fn()} onDragStart={vi.fn()} onClose={vi.fn()} onSeen={vi.fn()} />);
    render(ui);
    const itemUrls = () => calls.filter((c) => c.url.startsWith("/api/items?")).map((c) => new URL(c.url, "http://x").searchParams);
    return { calls, itemUrls };
  }

  it("filters by favourite, board and kind, and clears", async () => {
    const { itemUrls } = renderTray();
    await screen.findByTestId(`canvas-tray-item-${image.id}`);
    // The star on the tile shows the favourite.
    await waitFor(() => expect(screen.getByTestId(`favorite-${image.id}`).getAttribute("aria-pressed")).toBe("true"));

    const fav = screen.getByTestId("canvas-tray-tab-favourites");
    expect(fav.getAttribute("aria-selected")).toBe("false");
    fireEvent.click(fav);
    expect(fav.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(itemUrls().some((p) => p.get("favorite") === "1")).toBe(true));

    fireEvent.click(screen.getByTestId("canvas-tray-tab-boards"));
    for (const board of BOARDS) expect(await screen.findByTestId(`canvas-tray-board-${board.id}`)).toBeTruthy();
    fireEvent.click(screen.getByTestId("canvas-tray-board-b_mine"));
    await waitFor(() => expect(itemUrls().some((p) => p.get("board") === "b_mine" && p.get("favorite") === "1")).toBe(true));

    fireEvent.click(screen.getByTestId("canvas-tray-tab-kinds"));
    fireEvent.click(await screen.findByTestId("canvas-tray-kind-image"));
    await waitFor(() =>
      expect(itemUrls().some((p) => p.get("kind") === "image" && p.get("board") === "b_mine" && p.get("favorite") === "1")).toBe(true),
    );

    const before = itemUrls().length;
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(fav.getAttribute("aria-selected")).toBe("false");
    expect(screen.getByTestId("canvas-tray-tab-all").getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    await screen.findByTestId(`canvas-tray-item-${image.id}`);
    // The cleared query is the cached first one: no new filter params were sent.
    for (const p of itemUrls().slice(before)) expect([p.get("favorite"), p.get("board"), p.get("kind")]).toEqual([null, null, null]);
  });

  it("keeps the tile's Add button and accessible names, and the star does not start a drag", async () => {
    const onDragStart = vi.fn();
    stubFetch((url) =>
      url.pathname === "/api/items" ? Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } }) : Response.json({}, { status: 404 }),
    );
    const { ui } = wrap(<CanvasTray onAdd={vi.fn()} onDragStart={onDragStart} onClose={vi.fn()} onSeen={vi.fn()} />);
    render(ui);
    await screen.findByTestId(`canvas-tray-add-${image.id}`);
    const starBtn = screen.getByTestId(`favorite-${image.id}`);
    expect(starBtn.getAttribute("aria-label")).toBe(`Add to favourites · ${image.id}`);
    fireEvent.pointerDown(starBtn, { button: 0 });
    expect(onDragStart).not.toHaveBeenCalled();
    expect(screen.queryByRole("combobox")).toBeNull();
    for (const name of ["Favorites", "Boards", "Kind"]) expect(screen.getByRole("tab", { name })).toBeTruthy();
  });

  it("says so when there are no favourites", async () => {
    stubFetch((url) => {
      if (url.pathname === "/api/items")
        return url.searchParams.get("favorite") === "1"
          ? Response.json({ items: [], pageInfo: { nextCursor: null, total: 0 } })
          : Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } });
      return Response.json({}, { status: 404 });
    });
    const { ui } = wrap(<CanvasTray onAdd={vi.fn()} onDragStart={vi.fn()} onClose={vi.fn()} onSeen={vi.fn()} />);
    render(ui);
    await screen.findByTestId(`canvas-tray-item-${image.id}`);
    fireEvent.click(screen.getByTestId("canvas-tray-tab-favourites"));
    expect((await screen.findByTestId("canvas-tray-empty")).textContent).toBe("No favourites yet");
  });
});

describe("search page filters", () => {
  it("parses and writes the URL state", () => {
    const state = parseSearchParams({ q: [" neon ", "x"], favorite: "1", board: "motion", kind: "image" });
    expect(state).toEqual({ q: "neon", filters: { favorite: true, board: "motion", kind: "image" } });
    expect(searchHref(state)).toBe("/search?q=neon&favorite=1&board=motion&kind=image");
    expect(itemsQueryFor(state)).toEqual({ q: "neon", kind: "image", board: "motion", favorite: "1", limit: 60 });
    const bad = parseSearchParams({ favorite: "yes", kind: "not-a-kind", board: " " });
    expect(bad.filters).toEqual({ favorite: false, board: null, kind: null });
    expect(searchHref(bad)).toBe("/search");
    expect(emptyText({ q: "", filters: { favorite: true, board: null, kind: null } })).toMatch(/No favourites yet/);
    expect(emptyText({ q: "x", filters: { favorite: true, board: null, kind: null } })).toBe("No results for “x”.");
  });

  it("pushes the favourite, board and kind filters into the URL and keeps q", () => {
    const { ui } = wrap(<SearchFilters q="neon" filters={{ favorite: false, board: null, kind: null }} boards={BOARDS} />);
    const { rerender } = render(ui);
    fireEvent.click(screen.getByTestId("search-filter-favorite"));
    expect(router.push).toHaveBeenLastCalledWith("/search?q=neon&favorite=1", { scroll: false });

    rerender(wrap(<SearchFilters q="neon" filters={{ favorite: true, board: null, kind: null }} boards={BOARDS} />).ui);
    fireEvent.change(screen.getByTestId("search-filter-board"), { target: { value: "motion" } });
    expect(router.push).toHaveBeenLastCalledWith("/search?q=neon&favorite=1&board=motion", { scroll: false });

    rerender(wrap(<SearchFilters q="neon" filters={{ favorite: true, board: "motion", kind: null }} boards={BOARDS} />).ui);
    expect((screen.getByTestId("search-filter-board") as HTMLSelectElement).value).toBe("motion");
    fireEvent.change(screen.getByTestId("search-filter-kind"), { target: { value: "font-family" } });
    expect(router.push).toHaveBeenLastCalledWith("/search?q=neon&favorite=1&board=motion&kind=font-family", { scroll: false });

    fireEvent.click(screen.getByTestId("search-filter-clear"));
    expect(router.push).toHaveBeenLastCalledWith("/search?q=neon", { scroll: false });
  });

  it("search Clear removes the type as well as the other filters and keeps q", () => {
    const { ui } = wrap(<SearchFilters q="neon" filters={{ favorite: true, board: "motion", kind: "image" }} extra={{ type: "logo" }} boards={BOARDS} />);
    const { rerender } = render(ui);
    fireEvent.change(screen.getByTestId("search-filter-kind"), { target: { value: "video" } });
    expect(router.push).toHaveBeenLastCalledWith("/search?q=neon&favorite=1&board=motion&kind=video&type=logo", { scroll: false });
    fireEvent.click(screen.getByTestId("search-filter-clear"));
    expect(router.push).toHaveBeenLastCalledWith("/search?q=neon", { scroll: false });
    rerender(wrap(<SearchFilters q="neon" filters={{ favorite: false, board: null, kind: null }} extra={{ type: "logo" }} boards={BOARDS} />).ui);
    fireEvent.click(screen.getByTestId("search-filter-clear"));
    expect(router.push).toHaveBeenLastCalledWith("/search?q=neon", { scroll: false });
  });

  it("keeps a board from the URL selectable when the list does not have it", () => {
    const { ui } = wrap(<SearchFilters q="" filters={{ favorite: false, board: "gone", kind: null }} boards={BOARDS} />);
    render(ui);
    expect((screen.getByTestId("search-filter-board") as HTMLSelectElement).value).toBe("gone");
  });
});
