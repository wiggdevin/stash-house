import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Board } from "@stash/schema";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
import { BoardActions, NewBoardForm } from "@/library/BoardActions";

// Audit 2026-12-15 opus-library-kinds-r2-1: a second submit while the create is in flight makes no second board.
const board: Board = {
  id: "b_parent", slug: "b_parent", title: "Parent", description: null, cover: null, origin: "user",
  parentId: null, isPrivate: false, itemCount: 0, createdAt: null, updatedAt: null,
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubCreate(): string[] {
  const posts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/boards" && init?.method === "POST") {
      posts.push(String(init.body));
      return new Promise<Response>(() => {});
    }
    return new Response(null, { status: 404 });
  }));
  return posts;
}
const wrap = (ui: ReactNode) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
};

it("New board: a second submit while creating posts nothing", async () => {
  const posts = stubCreate();
  wrap(<NewBoardForm />);
  fireEvent.change(screen.getByTestId("boards-new-title"), { target: { value: "Moodboard" } });
  const form = screen.getByTestId("boards-new-submit").closest("form")!;
  fireEvent.submit(form);
  await waitFor(() => expect(posts).toHaveLength(1));
  await new Promise((r) => setTimeout(r, 20));
  fireEvent.submit(form);
  await new Promise((r) => setTimeout(r, 20));
  expect(posts).toHaveLength(1);
  expect((screen.getByTestId("boards-new-submit") as HTMLButtonElement).disabled).toBe(true);
});

it("Sub-board: a second submit while creating posts nothing", async () => {
  const posts = stubCreate();
  wrap(<BoardActions board={board} subBoardCount={0} />);
  fireEvent.click(screen.getByTestId("board-new-sub"));
  fireEvent.change(screen.getByTestId("board-action-input"), { target: { value: "Child" } });
  fireEvent.submit(screen.getByTestId("board-action-form"));
  await waitFor(() => expect(posts).toHaveLength(1));
  await new Promise((r) => setTimeout(r, 20));
  fireEvent.submit(screen.getByTestId("board-action-form"));
  await new Promise((r) => setTimeout(r, 20));
  expect(posts).toHaveLength(1);
  expect((screen.getByTestId("board-action-submit") as HTMLButtonElement).disabled).toBe(true);
});
