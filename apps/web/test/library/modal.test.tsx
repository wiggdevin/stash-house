import { fixtureScope, sharedFixtureStore } from "../fixture-store";
/**
 * Item modal flow in jsdom with real library data. next/link and next/navigation are mocked: this proves
 * the components (tile link -> /i/<id>, Esc -> one router.back(), direct page render), not Next's route
 * interception, which is checked in a real browser (agent-browser) instead.
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "stash-modal-"));
process.env.STASH_DB = join(dir, "stash.db");

const router = vi.hoisted(() => ({
  push: vi.fn((url: string) => window.history.pushState(null, "", url)),
  replace: vi.fn((url: string) => window.history.replaceState(null, "", url)),
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
  prefetch: vi.fn(),
}));

vi.mock("next/headers",()=>({headers:async()=>new Headers({host:"localhost"})}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

vi.mock("next/link", () => ({
  default: ({ href, children, onClick, scroll: _scroll, prefetch: _prefetch, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; scroll?: boolean; prefetch?: boolean }) => (
    <a
      href={href}
      {...rest}
      onClick={(e) => {
        onClick?.(e);
        if (e.defaultPrevented) return;
        e.preventDefault();
        router.push(href);
      }}
    >
      {children}
    </a>
  ),
}));

const { dataHome, getStore } = await import("@stash/data");
const { listItems, findItem, boardsForItem } = await import("@/library/server/catalog");
const itemsRoute = await import("@/app/api/items/route");
const boardsRoute = await import("@/app/api/boards/route");
const { LibraryGrid } = await import("@/library/LibraryGrid");
const { ItemModal } = await import("@/library/ItemModal");
const ItemPage = (await import("@/app/(library)/i/[itemId]/page")).default;

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeAll(() => {
  if (!existsSync(join(dataHome(), "library.json"))) {
    throw new Error(`STASH data home missing at ${dataHome()}; these tests need stash-library-data (set STASH_DATA_HOME).`);
  }
  // jsdom gaps: no layout observers, no matchMedia, no scrollTo.
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia;
  window.scrollTo = vi.fn() as typeof window.scrollTo;
  globalThis.IntersectionObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  } as unknown as typeof IntersectionObserver;
  // Route the client's fetches to the real handlers.
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://stash.test");
    // jsdom's AbortSignal is not the one undici's Request accepts: drop it, or every routed call throws.
    const req = new Request(url, { ...init, signal: undefined });
    if (url.pathname === "/api/items") return itemsRoute.GET(req);
    if (url.pathname === "/api/boards") return boardsRoute.GET(req);
    return new Response(JSON.stringify({ error: "not mocked" }), { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
});
afterAll(() => {
  vi.unstubAllGlobals();
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("item modal", () => {
  it("opening a tile changes the URL to /i/<id>", async () => {
    const page = listItems({ limit: 20 }, sharedFixtureStore());
    render(wrap(<LibraryGrid query={{ limit: 20 }} initial={{ items: page.items, pageInfo: { nextCursor: page.nextCursor, total: page.total } }} />));
    const links = await screen.findAllByTestId("grid-tile-link");
    expect(links.length).toBeGreaterThan(0);
    const first = links[0]!;
    const id = first.closest<HTMLElement>("[data-item-id]")!.dataset.itemId!;
    expect(first).toHaveProperty("href", expect.stringContaining(`/i/${encodeURIComponent(id)}`));
    expect(first.getAttribute("aria-label")).toBeTruthy();
    fireEvent.click(first);
    expect(router.push).toHaveBeenCalledWith(`/i/${encodeURIComponent(id)}`);
    expect(window.location.pathname).toBe(`/i/${encodeURIComponent(id)}`);
  });

  it("renders as a focus-trapped dialog, locks scroll, and Esc closes with one back()", async () => {
    const id = listItems({ limit: 1 }, sharedFixtureStore()).items[0]!.id;
    const item = findItem(id, sharedFixtureStore())!;
    const view = render(wrap(<ItemModal item={item} boards={boardsForItem(item, sharedFixtureStore())} />));
    const dialog = await screen.findByRole("dialog", { name: /save details/i });
    expect(dialog.dataset.testid).toBe("item-modal");
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.documentElement.style.overflow).toBe("hidden");
    expect(within(dialog).getByTestId("info-panel")).toBeTruthy();

    act(() => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    });
    act(() => {
      fireEvent.keyDown(document.body, { key: "Escape" });
    });
    expect(router.back).toHaveBeenCalledTimes(1);

    view.unmount();
    expect(document.documentElement.style.overflow).toBe("");
  });

  it("a direct load of /i/<id> renders the full page", async () => {
    const id = listItems({ board: "motion", limit: 1 }, sharedFixtureStore()).items[0]!.id;
    const el = await ItemPage({ params: Promise.resolve({ itemId: id }) });
    render(wrap(el));
    const page = await screen.findByTestId("item-page");
    expect(page.dataset.itemId).toBe(id);
    expect(screen.queryByTestId("item-modal")).toBeNull();
    expect(within(page).getByTestId("info-panel")).toBeTruthy();
    expect(within(page).getByRole("heading", { level: 1, name: findItem(id, sharedFixtureStore())!.title })).toBeTruthy();
    // related items load through the real /api/items handler
    expect((await screen.findAllByTestId("related-grid")).length).toBeGreaterThan(0);
    // "More like this" (similarTo) sits above "More from this board"
    const more = await screen.findByTestId("more-like-this");
    const boardHeading = within(page).getByRole("heading", { name: "More from this board" });
    expect(more.compareDocumentPosition(boardHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(more).getByRole("heading", { name: "More like this" })).toBeTruthy();
  });

  it("an unknown id is a 404", async () => {
    await expect(ItemPage({ params: Promise.resolve({ itemId: "no-such-item" }) })).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
