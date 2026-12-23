import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { makeSummary, qc, wrap } from "./_ui";
import { api } from "@/library/api-client";
import SearchPage from "@/app/(library)/(browse)/search/page";
import BoardPage from "@/app/(library)/(browse)/b/[boardId]/page";

const board = { id: "b_test", title: "References", origin: "user", itemCount: 1, description: "" };
vi.mock("@stash/data", () => ({ getStore: () => ({}) }));
vi.mock("@/lib/auth/page-context", () => ({ pageStoreScope: async () => ({}) }));
vi.mock("@/library/server/http", () => ({ safeDecode: decodeURIComponent }));
vi.mock("@/library/server/image-query", () => ({ resolveImageQuery: () => ({ ok: true, features: {} }) }));
vi.mock("@/library/server/catalog", () => ({
  findBoard: () => board, childBoards: () => [], allBoards: () => [],
  listItems: (query: { q?: string }) => ({ items: [makeSummary("one")], total: query.q ? 3 : 1, nextCursor: null }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({}), useSearchParams: () => new URLSearchParams(), usePathname: () => "/b/b_test" }));
vi.mock("@/library/PictureStatus", () => ({ CatchUp: () => null }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const header = async (description: string) => { board.description = description; render(wrap(await BoardPage({ params: Promise.resolve({ boardId: board.id }) }), qc(60000))); };

it("offers Select all in the empty selection bar and reveals Canvas in one tap", async () => {
  vi.spyOn(api, "saves").mockResolvedValue([{
    id: "s1", boardId: board.id, itemId: "one", part: null, note: null, order: "a0", savedAt: "2026-12-01",
  }]);
  await header("");
  const headerRow = screen.getByTestId("board-header");
  const back = within(headerRow).getByRole("link", { name: "Back to boards" });
  expect(back.classList.contains("max-sm:size-11")).toBe(true);
  expect(back.classList.contains("max-sm:-ml-4")).toBe(true);
  expect(within(headerRow).getAllByRole("button")).toEqual([
    screen.getByRole("button", { name: "Select" }), screen.getByTestId("share-button"), screen.getByTestId("board-more"),
  ]);
  fireEvent.click(screen.getByRole("button", { name: "Select" }));
  const bar = within(screen.getByRole("group", { name: "Board selection" }));
  const all = await bar.findByRole("button", { name: "Select all 1" });
  expect(bar.getByText("0")).toBeTruthy();
  expect(bar.getAllByRole("button")).toEqual([all, bar.getByRole("button", { name: "Cancel" })]);
  expect(all.textContent).toBe("Select all");
  const select = within(headerRow).getByRole("button", { name: "Select", pressed: true });
  expect([...select.classList]).toEqual(expect.arrayContaining(["bg-pressed", "text-paper", "ring-inset"]));
  fireEvent.click(all);
  expect(bar.getByText("1")).toBeTruthy();
  expect(bar.getByRole("button", { name: "Canvas" })).toBeTruthy();
  fireEvent.click(bar.getByRole("button", { name: "Clear all" }));
  expect(bar.getByText("0")).toBeTruthy();
  const more = screen.getByTestId("board-more");
  fireEvent.click(more);
  const menu = within(screen.getByTestId("board-more-menu"));
  expect(menu.queryByTestId("board-delete")).toBeNull();
  expect(menu.queryByRole("button", { name: /Select all/ })).toBeNull();
  fireEvent.click(more);
  expect(document.activeElement).toBe(more);
  fireEvent.click(bar.getByTestId("selection-cancel"));
  expect(screen.queryByTestId("selection-bar")).toBeNull();
  expect(within(headerRow).getByRole("button", { name: "Select", pressed: false }).classList.contains("bg-pressed")).toBe(false);
});

it("groups the live save count with the search heading and short Smart board action", async () => {
  render(wrap(await SearchPage({ searchParams: Promise.resolve({ q: "footer" }) }), qc(60000)));
  const row = within(screen.getByTestId("search-heading").parentElement!);
  expect(row.getByTestId("grid-count").textContent).toBe("3 saves");
  expect(row.getByRole("button", { name: "Keep this as a smart board" }).textContent).toBe("Smart board");
  expect(screen.getAllByTestId("grid-count")).toHaveLength(1);
});

it("titles a colour search with its swatch and hex code alongside the count", async () => {
  render(wrap(await SearchPage({ searchParams: Promise.resolve({ nearColor: "ff5500" }) }), qc(60000)));
  const heading = screen.getByRole("heading", { level: 1, name: /#ff5500/ });
  expect(heading.querySelector<HTMLElement>('[aria-hidden="true"]')?.style.backgroundColor).toBe("rgb(255, 85, 0)");
  expect(within(heading.parentElement!).getByTestId("grid-count").textContent).toBe("1 save in #ff5500");
});

it("links a Savee-synced board without exposing its marker and keeps other descriptions plain", async () => {
  const url = "https://savee.com/owner/boards/refs/", id = "abcdef1234567890abcdef12";
  await header(`Synced from Savee, one way: ${url} (savee board ${id})`);
  expect(screen.getByTestId("board-meta").contains(screen.getByTestId("grid-count"))).toBe(true);
  expect(screen.queryByRole("button", { name: "Filters" })).toBeNull();
  expect(screen.getByTestId("board-meta").textContent).toBe("1 save");
  expect(screen.getByRole("link", { name: "Synced from Savee" })).toMatchObject({ href: url, target: "_blank", rel: "noopener noreferrer" });
  expect(screen.getByTestId("board-header").textContent).not.toContain(id);
  for (const text of ["My references", `Synced from Savee, one way: https://savee.com.example.org/ (savee board ${id})`]) {
    cleanup(); await header(text);
    expect(screen.getByText(text).closest("a")).toBeNull();
  }
});

it("titles picture search results Similar pictures", async () => {
  vi.spyOn(api, "items").mockResolvedValue({ items: [makeSummary("one")], pageInfo: { total: 1, nextCursor: null } });
  render(wrap(await SearchPage({ searchParams: Promise.resolve({ imageQueryId: "picture_id" }) }), qc(60000)));
  expect(screen.getByTestId("search-heading").textContent).toBe("Similar pictures");
  expect(await screen.findByText("1 save")).toBe(screen.getByTestId("grid-count"));
});
