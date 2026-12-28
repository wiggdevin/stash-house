import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sharedFixtureStore } from "../fixture-store";
import { assertLibraryHome, initTempEnv } from "./_helpers";

const env = initTempEnv("stash-modal-");
const router = vi.hoisted(() => ({ push: vi.fn((u: string) => window.history.pushState(null, "", u)), replace: vi.fn((u: string) => window.history.replaceState(null, "", u)), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "localhost" }) }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => window.location.pathname, useSearchParams: () => new URLSearchParams(window.location.search), notFound: () => { throw new Error("NEXT_NOT_FOUND"); } }));
vi.mock("next/link", () => ({
  default: ({ href, children, onClick, scroll: _s, prefetch: _p, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; scroll?: boolean; prefetch?: boolean }) => (
    <a href={href} {...rest} onClick={(e) => { onClick?.(e); if (!e.defaultPrevented) { e.preventDefault(); router.push(href); } }}>{children}</a>
  ),
}));

const { dataHome, getStore } = await import("@stash/data");
const { listItems, findItem, boardsForItem } = await import("@/library/server/catalog");
const [itemsRoute, boardsRoute] = await Promise.all([import("@/app/api/items/route"), import("@/app/api/boards/route")]);
const { LibraryGrid } = await import("@/library/LibraryGrid");
const { ItemModal } = await import("@/library/ItemModal");
const ItemPage = (await import("@/app/(library)/i/[itemId]/page")).default;

const wrap = (children: ReactNode) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })}>{children}</QueryClientProvider>;

beforeAll(() => {
  assertLibraryHome(dataHome);
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia;
  window.scrollTo = vi.fn() as typeof window.scrollTo;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as unknown as typeof IntersectionObserver;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://stash.test"), req = new Request(url, { ...init, signal: undefined });
    if (url.pathname === "/api/items") return itemsRoute.GET(req);
    if (url.pathname === "/api/boards") return boardsRoute.GET(req);
    return new Response(JSON.stringify({ error: "not mocked" }), { status: 404 });
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); window.history.replaceState(null, "", "/"); });
afterAll(() => { vi.unstubAllGlobals(); env.cleanup(getStore); });

describe("item modal & direct page", () => {
  it("opens tile to /i/<id>, traps focus & locks scroll in modal, renders full page, and 404s unknown", async () => {
    const page = listItems({ limit: 20 }, sharedFixtureStore());
    render(wrap(<LibraryGrid query={{ limit: 20 }} initial={{ items: page.items, pageInfo: { nextCursor: page.nextCursor, total: page.total } }} />));
    const first = (await screen.findAllByTestId("grid-tile-link"))[0]!;
    const id = first.closest<HTMLElement>("[data-item-id]")!.dataset.itemId!;
    fireEvent.click(first);
    expect(router.push).toHaveBeenCalledWith(`/i/${encodeURIComponent(id)}`);
    cleanup();

    const item = findItem(id, sharedFixtureStore())!;
    const view = render(wrap(<ItemModal item={item} boards={boardsForItem(item, sharedFixtureStore())} />));
    const dialog = await screen.findByRole("dialog", { name: /save details/i });
    expect([dialog.contains(document.activeElement), document.documentElement.style.overflow]).toEqual([true, "hidden"]);
    expect(within(dialog).getByTestId("item-back").getAttribute("aria-keyshortcuts")).toBe("Escape");
    const info = within(dialog).getByTestId("item-info-toggle");
    fireEvent.keyDown(dialog, { key: "i" });
    expect(within(dialog).queryByTestId("info-panel")).toBeNull();
    fireEvent.click(info);
    expect(within(dialog).getByTestId("info-panel")).toBeTruthy();
    fireEvent.keyDown(dialog, { key: "s" });
    const save = await screen.findByTestId("save-dialog");
    fireEvent.keyDown(save, { key: "Escape" });
    expect(screen.queryByTestId("save-dialog")).toBeNull();
    expect(router.back).not.toHaveBeenCalled();
    act(() => { fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }); });
    act(() => { fireEvent.keyDown(document.body, { key: "Escape" }); });
    expect(router.back).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(document.documentElement.style.overflow).toBe("");

    const motionId = listItems({ board: "motion", limit: 1 }, sharedFixtureStore()).items[0]!.id;
    render(wrap(await ItemPage({ params: Promise.resolve({ itemId: motionId }) })));
    const full = await screen.findByTestId("item-page");
    expect([full.dataset.itemId, screen.queryByTestId("item-modal")]).toEqual([motionId, null]);
    expect(within(full).getByRole("heading", { level: 1, name: findItem(motionId, sharedFixtureStore())!.title })).toBeTruthy();
    const more = await screen.findByTestId("more-like-this");
    expect(more.compareDocumentPosition(within(full).getByRole("heading", { name: "More from this board" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await expect(ItemPage({ params: Promise.resolve({ itemId: "no-such-item" }) })).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
