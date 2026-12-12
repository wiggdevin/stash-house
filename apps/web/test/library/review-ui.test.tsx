import { fixtureScope } from "../fixture-store";
/**
 * Library UI fixes from the 2026-12-07 review: focus trap, Cmd+K under a dialog, Escape in fields, board delete
 * confirm, create-then-save errors, the grid inside the modal's scroll box, and hover-only actions.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useRef, type AnchorHTMLAttributes, type ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "stash-review-ui-"));
process.env.STASH_DB = join(dir, "stash.db");

const router = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
  prefetch: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, scroll: _s, prefetch: _p, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; scroll?: boolean; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { getStore } = await import("@stash/data");
const boardsRoute = await import("@/app/api/boards/route");
const boardRoute = await import("@/app/api/boards/[id]/route");
const { useFocusTrap } = await import("@/library/focus-trap");
const { Nav } = await import("@/library/Nav");
const { BoardActions } = await import("@/library/BoardActions");
const { childBoards } = await import("@/library/server/catalog");
const { SaveButton } = await import("@/library/SaveToBoard");
const { MasonryGrid, scrollerOf, HOVER_ACTION } = await import("@/library/MasonryGrid");
const { FIXTURES } = await import("@stash/schema/fixtures");
const { summaryFromItem } = await import("@/canvas/summary");

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

let failSaves = false;
let failDelete = false;
beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia;
  window.scrollTo = vi.fn() as typeof window.scrollTo;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://127.0.0.1");
    const req = new Request(url, init);
    if (url.pathname === "/api/boards") return init?.method === "POST" ? boardsRoute.POST(req) : boardsRoute.GET(req);
    if (url.pathname === "/api/saves" && failSaves) return Response.json({ error: "disk full" }, { status: 500 });
    if (url.pathname.startsWith("/api/boards/") && init?.method === "DELETE") {
      if (failDelete) return Response.json({ error: "board is busy" }, { status: 409 });
      return boardRoute.DELETE(req, { params: Promise.resolve({ id: decodeURIComponent(url.pathname.split("/").pop()!) }) });
    }
    return Response.json({ error: "not mocked" }, { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  failSaves = false;
  failDelete = false;
});
afterAll(() => {
  vi.unstubAllGlobals();
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

function Trap({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);
  return (
    <div ref={ref} tabIndex={-1} data-testid="trap">
      {children}
    </div>
  );
}

describe("focus trap", () => {
  it("Tab skips inert and hidden controls when it wraps", () => {
    render(
      <Trap>
        <button data-testid="first">first</button>
        <button data-testid="last">last</button>
        <div inert>
          <button>inert</button>
        </div>
        <div style={{ display: "none" }}>
          <button>gone</button>
        </div>
        <div style={{ visibility: "hidden" }}>
          <button>hidden</button>
        </div>
      </Trap>,
    );
    screen.getByTestId("last").focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByTestId("first"));
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByTestId("last"));
  });
});

describe("nav search keys", () => {
  it("Cmd+K focuses search, but not while a dialog holds focus", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const withQ = (n: ReactNode) => <QueryClientProvider client={client}>{n}</QueryClientProvider>;
    const view = render(withQ(<Nav />));
    const search = screen.getByTestId("nav-search");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(document.activeElement).toBe(search);
    search.blur();
    view.rerender(
      withQ(
        <>
          <Nav />
          <Trap>
            <button>inside</button>
          </Trap>
        </>,
      ),
    );
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(document.activeElement).not.toBe(search);
  });

  it("Escape in the search field is handled there only", () => {
    render(wrap(<Nav />));
    const search = screen.getByTestId("nav-search");
    search.focus();
    const notPrevented = fireEvent.keyDown(search, { key: "Escape" });
    expect(notPrevented).toBe(false);
    expect(document.activeElement).not.toBe(search);
  });
});

async function userBoard(title: string) {
  const res = await boardsRoute.POST(new Request("http://127.0.0.1/api/boards", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) }));
  return ((await res.json()) as { board: import("@stash/schema").Board }).board;
}

describe("board delete confirm", () => {
  it.each(["none", "child", "grandchild"] as const)("explains deletion with descendants through %s", async (depth) => {
    const store = getStore(fixtureScope());
    const board = store.createBoard({ title: "Root" });
    if (depth !== "none") {
      const child = store.createBoard({ title: "Child", parentId: board.id });
      if (depth === "grandchild") store.createBoard({ title: "Grandchild", parentId: child.id });
    }
    render(wrap(<BoardActions board={board} subBoardCount={childBoards(board.id, store).length} />));
    fireEvent.click(screen.getByTestId("board-delete"));
    const question = depth === "none"
      ? "Delete this board and its saves?"
      : "Delete this board, all its sub-boards and every save on these boards?";
    expect(screen.getByTestId("board-delete-confirm").textContent).toBe(
      `${question} Items stay in the library and on other boards.`,
    );
  });

  it("can be cancelled with a button or Escape and shows a failed delete", async () => {
    const board = await userBoard("Review delete");
    render(wrap(<BoardActions board={board} subBoardCount={0} />));
    fireEvent.click(screen.getByTestId("board-delete"));
    fireEvent.click(screen.getByTestId("board-delete-cancel"));
    expect(screen.queryByTestId("board-delete-confirm")).toBeNull();

    fireEvent.click(screen.getByTestId("board-delete"));
    const confirm = screen.getByTestId("board-delete-confirm");
    expect(fireEvent.keyDown(confirm, { key: "Escape" })).toBe(false);
    expect(screen.queryByTestId("board-delete-confirm")).toBeNull();

    failDelete = true;
    fireEvent.click(screen.getByTestId("board-delete"));
    fireEvent.click(screen.getByTestId("board-delete-confirm"));
    expect((await screen.findByTestId("board-action-error")).textContent).toContain("board is busy");
    expect(router.push).not.toHaveBeenCalled();
  });
});

describe("save dialog", () => {
  it("reports a save that fails after a new board was created", async () => {
    failSaves = true;
    render(wrap(<SaveButton itemIds={[FIXTURES.image.id]} />));
    fireEvent.click(screen.getByTestId("save-button"));
    fireEvent.change(await screen.findByTestId("new-board-title"), { target: { value: "Review new board" } });
    fireEvent.click(screen.getByTestId("new-board-submit"));
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/Created "Review new board" but could not save to it: disk full/));
  });
});

describe("masonry grid", () => {
  const items = [summaryFromItem(FIXTURES.image)];

  it("follows the nearest scroll container (the item modal), not the window", () => {
    const winAdd = vi.spyOn(window, "addEventListener");
    render(
      <div data-scroll-container data-testid="scroller">
        <MasonryGrid items={items} trackOrder={false} />
      </div>,
    );
    const scroller = screen.getByTestId("scroller");
    expect(scrollerOf(screen.getByTestId("masonry-grid"))).toBe(scroller);
    expect(winAdd.mock.calls.map((c) => c[0])).not.toContain("scroll");
    winAdd.mockRestore();
    // A scroll of the container is read back through its scrollTop.
    Object.defineProperty(scroller, "scrollTop", { value: 400, configurable: true });
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(screen.getByTestId("masonry-grid")).toBeTruthy();
  });

  it("hover actions take no pointer events until shown", () => {
    render(wrap(<MasonryGrid items={items} trackOrder={false} />));
    const save = screen.getByTestId("save-button");
    for (const c of HOVER_ACTION.split(" ")) expect(save.className).toContain(c);
  });
});
