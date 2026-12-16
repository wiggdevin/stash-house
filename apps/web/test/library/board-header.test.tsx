import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import BoardPage from "@/app/(library)/(browse)/b/[boardId]/page";

const board = { id: "b_test", title: "References", origin: "user", itemCount: 1, description: "" };
vi.mock("@stash/data", () => ({ getStore: () => ({}) }));
vi.mock("@/lib/auth/page-context", () => ({ pageStoreScope: async () => ({}) }));
vi.mock("@/library/server/http", () => ({ safeDecode: decodeURIComponent }));
vi.mock("@/library/server/catalog", () => ({
  findBoard: () => board, childBoards: () => [], listItems: () => ({ items: [], total: 1 }),
}));
vi.mock("@/library/BoardActions", () => ({ BoardActions: () => null }));
vi.mock("@/library/boards/BoardTools", () => ({ BoardTools: () => null }));
vi.mock("@/library/LibraryGrid", () => ({ LibraryGrid: () => null }));
afterEach(cleanup);

async function header(description: string) {
  board.description = description;
  render(await BoardPage({ params: Promise.resolve({ boardId: board.id }) }));
}

it("shows a single save and links to the synced board without exposing its marker", async () => {
  const url = "https://savee.com/owner/boards/refs/";
  const id = "abcdef1234567890abcdef12";
  await header(`Synced from Savee, one way: ${url} (savee board ${id})`);
  expect(screen.getByTestId("board-meta").textContent).toBe("1 save");
  expect(screen.getByRole("link", { name: "Synced from Savee" })).toMatchObject({
    href: url, target: "_blank", rel: "noopener noreferrer",
  });
  expect(screen.getByTestId("board-header").textContent).not.toContain(id);
});

it.each(["My references", "Synced from Savee, one way: https://savee.com.example.org/ (savee board abcdef1234567890abcdef12)"])(
  "keeps other descriptions as plain text: %s", async (description) => {
    await header(description);
    expect(screen.getByText(description).closest("a")).toBeNull();
  },
);
