import { GlobalAgentDock } from "@/agent-ui/GlobalAgentDock";
import { fixtureScope } from "../fixture-store";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useRef, type ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { qc, wrap } from "./_ui";

const dir = mkdtempSync(join(tmpdir(), "stash-review-ui-"));
process.env.STASH_DB = join(dir, "stash.db");

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: ({ scroll: _s, prefetch: _p, ...p }: Record<string, unknown>) => <a {...p} /> }));

const { getStore } = await import("@stash/data");
const [boardsRoute, boardRoute, { useFocusTrap }, { Nav }, { BoardTools }, { SaveButton }, { MasonryGrid, scrollerOf, HOVER_ACTION }, { FIXTURES }, { summaryFromItem }] = await Promise.all([
  import("@/app/api/boards/route"), import("@/app/api/boards/[id]/route"), import("@/library/focus-trap"),
  import("@/library/Nav"), import("@/library/boards/BoardTools"),
  import("@/library/SaveToBoard"), import("@/library/MasonryGrid"), import("@stash/schema/fixtures"), import("@/canvas/summary"),
]);
const { ConfirmDialog } = await import("@/library/boards/ConfirmDialog");
const { hideToast, Toaster } = await import("@/library/Toast");

const deletions = await import("@/app/api/boards/deletions/route");
let failSaves = false, failDelete = false;
beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia;
  window.scrollTo = vi.fn() as typeof window.scrollTo;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    // jsdom's AbortSignal belongs to a different realm than Node's Request.
    const url = new URL(String(input), "http://127.0.0.1"), req = new Request(url, { ...init, signal: undefined });
    if (url.pathname === "/api/boards/deletions") {
      if (failDelete && !JSON.parse(String(init?.body)).preview) return Response.json({ error: "board is busy" }, { status: 409 });
      return deletions.POST(req);
    }
    if (url.pathname === "/api/boards") return init?.method === "POST" ? boardsRoute.POST(req) : boardsRoute.GET(req);
    if (url.pathname === "/api/saves" && failSaves) return Response.json({ error: "disk full" }, { status: 500 });
    if (url.pathname.startsWith("/api/boards/") && init?.method === "DELETE") {
      return failDelete ? Response.json({ error: "board is busy" }, { status: 409 }) : boardRoute.DELETE(req, { params: Promise.resolve({ id: decodeURIComponent(url.pathname.split("/").pop()!) }) });
    }
    return Response.json({ error: "not mocked" }, { status: 404 });
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); failSaves = false; failDelete = false; });
afterAll(() => { vi.unstubAllGlobals(); getStore(fixtureScope()).close(); rmSync(dir, { recursive: true, force: true }); });

function Trap({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);
  return <div ref={ref} role="dialog" tabIndex={-1} data-testid="trap">{children}</div>;
}

describe("focus trap & nav search keys", () => {
  it("keeps focus inside a replacement dialog when the previous trap unmounts", () => {
    const view = render(<button>Review</button>);
    screen.getByText("Review").focus();
    view.rerender(<><button>Review</button><Trap key="preview"><button data-autofocus>Cancel</button></Trap></>);
    expect(document.activeElement).toBe(screen.getByText("Cancel"));

    view.rerender(<><button>Review</button><Trap key="compare"><button data-autofocus>Close</button><button autoFocus>Ben</button></Trap></>);
    expect(document.activeElement).toBe(screen.getByText("Ben"));

    view.rerender(<button>Review</button>);
    expect(document.activeElement).toBe(screen.getByText("Review"));
  });

  it("wraps Tab past inert/hidden controls, gates Cmd+K under a dialog, and keeps Escape in search", () => {
    render(<Trap><button data-testid="first">first</button><button data-testid="last">last</button><div inert><button>inert</button></div><div style={{ display: "none" }}><button>gone</button></div><div style={{ visibility: "hidden" }}><button>hidden</button></div></Trap>);
    screen.getByTestId("last").focus();
    fireEvent.keyDown(document, { key: "Tab" }); expect(document.activeElement).toBe(screen.getByTestId("first"));
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true }); expect(document.activeElement).toBe(screen.getByTestId("last"));

    cleanup(); const client = qc();
    const view = render(wrap(<><Nav /><GlobalAgentDock /></>, client));
    const search = screen.getByTestId("nav-search");
    fireEvent.keyDown(window, { key: "k", metaKey: true }); expect(document.activeElement).toBe(search);
    expect(fireEvent.keyDown(search, { key: "Escape" })).toBe(false); expect(document.activeElement).not.toBe(search);
    view.rerender(wrap(<><Nav /><GlobalAgentDock /><Trap><button>inside</button></Trap></>, client));
    fireEvent.keyDown(window, { key: "k", metaKey: true }); expect(document.activeElement).not.toBe(search);
  });
});

describe("board delete, save dialog & masonry grid", () => {
  function openDelete() {
    fireEvent.click(screen.getByTestId("board-more"));
    fireEvent.click(screen.getByTestId("board-delete"));
  }
  it.each(["none", "child", "grandchild"] as const)("explains deletion with descendants through %s", async (depth) => {
    const store = getStore(fixtureScope()), board = store.createBoard({ title: "Root" });
    if (depth !== "none") { const child = store.createBoard({ title: "Child", parentId: board.id }); if (depth === "grandchild") store.createBoard({ title: "Grandchild", parentId: child.id }); }
    render(wrap(<BoardTools board={board} canDelete />));
    openDelete();
    const n = depth === "none" ? 1 : depth === "child" ? 2 : 3;
    await screen.findByText(new RegExp(n + " boards? will be deleted"));
    expect(screen.getByText(/Items stay in your library and on other boards/)).toBeTruthy();
  });

  it("focuses Cancel, or the dialog's own first field, and returns focus on close", () => {
    const dialog = (field = false) => <ConfirmDialog testId="ask" title="Sure?" confirm="Go" onConfirm={vi.fn()} onCancel={vi.fn()}>{field ? <input data-autofocus aria-label="Name" /> : "Text"}</ConfirmDialog>;
    const view = render(<button>More</button>);
    screen.getByText("More").focus();
    view.rerender(<><button>More</button>{dialog()}</>);
    expect(document.activeElement).toBe(screen.getByTestId("ask-cancel"));
    view.rerender(<button>More</button>);
    expect(document.activeElement).toBe(screen.getByText("More"));
    view.rerender(<><button>More</button>{dialog(true)}</>);
    expect(document.activeElement).toBe(screen.getByLabelText("Name"));
  });

  it("reports a save that fails after the dialog closes and leaves the name field alone on touch", async () => {
    failSaves = true;
    const touch = vi.spyOn(window, "matchMedia").mockImplementation(q => ({ matches: q.includes("coarse"), addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    try {
      render(wrap(<><Toaster /><SaveButton itemIds={[FIXTURES.image.id]} /></>));
      fireEvent.click(screen.getByTestId("save-button"));
      expect(document.activeElement).toBe(await screen.findByTestId("save-dialog"));
      fireEvent.change(screen.getByTestId("new-board-title"), { target: { value: "Late" } });
      fireEvent.click(screen.getByTestId("new-board-submit"));
      fireEvent.click(screen.getByTestId("save-dialog-close"));
      expect((await screen.findByTestId("toast")).textContent).toBe('Created "Late" but could not save to it: disk full');
    } finally { touch.mockRestore(); act(() => hideToast()); }
  });

  it("cancels delete via button/Escape, surfaces delete & save-after-create errors, and tracks nearest scroller + hover actions", async () => {
    const res = await boardsRoute.POST(new Request("http://127.0.0.1/api/boards", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Review delete" }) }));
    const { board } = (await res.json()) as { board: import("@stash/schema").Board };
    render(wrap(<BoardTools board={board} canDelete />));
    openDelete(); fireEvent.click(screen.getByTestId("board-delete-cancel"));
    expect(screen.queryByTestId("board-delete-confirm")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("board-more"));
    openDelete();
    expect(fireEvent.keyDown(screen.getByTestId("board-delete-confirm"), { key: "Escape" })).toBe(false);
    expect(screen.queryByTestId("board-delete-confirm")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("board-more"));
    failDelete = true; openDelete(); await screen.findByText(/1 board will be deleted/); fireEvent.click(screen.getByTestId("board-delete-confirm"));
    expect((await screen.findByTestId("board-action-error")).textContent).toContain("boards changed");
    expect(router.push).not.toHaveBeenCalled();

    cleanup(); failSaves = true;
    render(wrap(<SaveButton itemIds={[FIXTURES.image.id]} />));
    fireEvent.click(screen.getByTestId("save-button"));
    fireEvent.change(await screen.findByTestId("new-board-title"), { target: { value: "Review new board" } });
    fireEvent.click(screen.getByTestId("new-board-submit"));
    await waitFor(() => expect(screen.getByText(/^Created "Review new board" but could not save to it: disk full/).getAttribute("role")).toBe("alert"));

    cleanup(); const items = [summaryFromItem(FIXTURES.image)];
    const winAdd = vi.spyOn(window, "addEventListener");
    render(wrap(<div data-scroll-container data-testid="scroller"><MasonryGrid items={items} trackOrder={false} /></div>));
    const scroller = screen.getByTestId("scroller");
    expect(scrollerOf(screen.getByTestId("masonry-grid"))).toBe(scroller);
    expect(winAdd.mock.calls.map((c) => c[0])).not.toContain("scroll");
    winAdd.mockRestore();
    Object.defineProperty(scroller, "scrollTop", { value: 400, configurable: true });
    act(() => { scroller.dispatchEvent(new Event("scroll")); });
    const save = screen.getByTestId("save-button");
    for (const c of HOVER_ACTION.split(" ")) expect(save.className).toContain(c);
  });
});
