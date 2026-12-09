/**
 * Maker-B board tools UI: the sort popup (prefs), duplicate with a preview dialog, and merge through the board picker
 * with an impact preview. fetch is a stub that records every call.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Board } from "@stash/schema";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/b/b_target", useSearchParams: () => new URLSearchParams() }));

const { BoardTools } = await import("@/library/boards/BoardTools");

const board = (id: string, title: string, origin: Board["origin"] = "user", itemCount = 4): Board => ({
  id, slug: id, title, description: null, cover: null, origin, parentId: null, isPrivate: false, itemCount, createdAt: null, updatedAt: null,
});
const TARGET = board("b_target", "Type");
let calls: { method: string; url: string; body: unknown }[];
let sort = "custom";

beforeEach(() => {
  calls = [];
  sort = "custom";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      const ok = (b: unknown, status = 200) => Response.json(b, { status });
      if (url.endsWith("/prefs")) {
        if (method === "PUT") sort = (body as { sort: string }).sort;
        return ok({ prefs: { boardId: "b_target", sort, seed: sort === "random" ? 7 : 0 } });
      }
      if (url === "/api/boards") return ok({ boards: [TARGET, board("b_a", "Posters", "user", 3), board("b_b", "Grids", "user", 2), board("lib", "Library one", "library")] });
      if (url.includes("/duplicate"))
        return url.includes("preview=1")
          ? ok({ preview: true, impact: { sourceId: "b_target", title: "Type copy", items: 4 }, board: null })
          : ok({ preview: false, impact: { sourceId: "b_target", title: "Type copy", items: 4 }, board: board("b_copy", "Type copy") }, 201);
      if (url.includes("/merge"))
        return ok({ preview: url.includes("preview=1"), impact: { targetId: "b_target", moved: 4, duplicates: 1, deletedBoards: ["b_a", "b_b"], totalAfter: 8 } });
      return ok({ error: "not mocked" }, 404);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function wrap(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
}

describe("board sort", () => {
  it("shows the saved sort, sets a new one and refreshes the board", async () => {
    render(wrap(<BoardTools board={TARGET} />));
    await waitFor(() => expect(screen.getByTestId("board-sort").getAttribute("aria-label")).toBe("Sort: Custom"));
    fireEvent.click(screen.getByTestId("board-sort"));
    expect(screen.getByRole("radio", { name: "Custom" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByTestId("board-sort-random"));
    await waitFor(() => expect(screen.getByTestId("board-sort").getAttribute("aria-label")).toBe("Sort: Random"));
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ sort: "random" });
    expect(router.refresh).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("board-sort"));
    fireEvent.click(screen.getByTestId("board-sort-reshuffle"));
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
  });

  it("library boards get the sort but not duplicate or merge", async () => {
    render(wrap(<BoardTools board={board("lib", "Library one", "library")} />));
    expect(screen.getByTestId("board-sort")).toBeTruthy();
    expect(screen.queryByTestId("board-more")).toBeNull();
  });
});

describe("duplicate and merge", () => {
  it("previews a duplicate, then creates it and opens the copy", async () => {
    render(wrap(<BoardTools board={TARGET} />));
    fireEvent.click(screen.getByTestId("board-more"));
    fireEvent.click(screen.getByTestId("board-duplicate"));
    const dialog = await screen.findByRole("dialog", { name: 'Duplicate "Type"?' });
    expect(dialog.textContent).toContain("Type copy");
    expect(dialog.textContent).toContain("4 saves");
    expect(calls.filter((c) => c.url.includes("/duplicate"))).toHaveLength(1); // the preview only
    fireEvent.click(within(dialog).getByTestId("board-duplicate-dialog-confirm"));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/b/b_copy"));
    expect(screen.queryByTestId("board-duplicate-dialog")).toBeNull();
  });

  it("cancels a duplicate with Escape and changes nothing", async () => {
    render(wrap(<BoardTools board={TARGET} />));
    fireEvent.click(screen.getByTestId("board-more"));
    fireEvent.click(screen.getByTestId("board-duplicate"));
    await screen.findByTestId("board-duplicate-dialog");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("board-duplicate-dialog")).toBeNull();
    expect(calls.some((c) => c.url.includes("/duplicate") && !c.url.includes("preview=1"))).toBe(false);
  });

  it("picks boards to merge (user boards only, not itself), previews the impact and merges", async () => {
    render(wrap(<BoardTools board={TARGET} />));
    fireEvent.click(screen.getByTestId("board-more"));
    fireEvent.click(screen.getByTestId("board-merge"));
    const picker = screen.getByTestId("board-merge-picker");
    await within(picker).findByTestId("board-merge-pick-b_a");
    expect(within(picker).queryByTestId("board-merge-pick-b_target")).toBeNull();
    expect(within(picker).queryByTestId("board-merge-pick-lib")).toBeNull();
    expect((within(picker).getByTestId("board-merge-next") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(picker).getByRole("checkbox", { name: /Posters/ }));
    fireEvent.click(within(picker).getByRole("checkbox", { name: /Grids/ }));
    fireEvent.click(within(picker).getByTestId("board-merge-next"));
    const dialog = await screen.findByRole("dialog", { name: 'Merge 2 boards into "Type"?' });
    expect(within(dialog).getByTestId("board-merge-impact").textContent).toBe("4 saves move here, 1 already here is skipped. This board then has 8.");
    expect(dialog.textContent).toContain("The 2 merged boards are deleted.");
    expect(calls.find((c) => c.url.includes("/merge?preview=1"))?.body).toEqual({ sourceIds: ["b_a", "b_b"], deleteSources: true });
    fireEvent.click(within(dialog).getByTestId("board-merge-dialog-confirm"));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/boards/b_target/merge")).toBe(true));
    await waitFor(() => expect(screen.queryByTestId("board-merge-dialog")).toBeNull());
    expect(router.refresh).toHaveBeenCalled();
  });
});
