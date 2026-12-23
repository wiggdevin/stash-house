import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { qc, wrap } from "./_ui";
import BoardPage from "@/app/(library)/(browse)/b/[boardId]/page";

const board = { id: "b_test", title: "References", origin: "user", itemCount: 1, description: "" };
vi.mock("@stash/data", () => ({ getStore: () => ({}) }));
vi.mock("@/lib/auth/page-context", () => ({ pageStoreScope: async () => ({}) }));
vi.mock("@/library/server/http", () => ({ safeDecode: decodeURIComponent }));
vi.mock("@/library/server/catalog", () => ({ findBoard: () => board, childBoards: () => [], listItems: () => ({ items: [], total: 1 }) }));
vi.mock("@/library/BoardActions", () => ({ BoardActions: () => null }));
vi.mock("@/library/boards/BoardTools", () => ({ BoardTools: () => null }));
vi.mock("next/navigation", () => ({ useRouter: () => ({}), useSearchParams: () => new URLSearchParams(), usePathname: () => "/b/b_test" }));
vi.mock("@/library/PictureStatus", () => ({ CatchUp: () => null }));
afterEach(cleanup);

const header = async (description: string) => { board.description = description; render(wrap(await BoardPage({ params: Promise.resolve({ boardId: board.id }) }), qc(60000))); };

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
