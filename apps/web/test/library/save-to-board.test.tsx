import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Board } from "@stash/schema";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
import { SaveButton } from "@/library/SaveToBoard";

const board = (id: string, title: string): Board => ({
  id, slug: id, title, description: null, cover: null, origin: "user",
  parentId: null, isPrivate: false, itemCount: 0, createdAt: null, updatedAt: null,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("does not start another save while creating and saving to a new board", async () => {
  const existing = board("b_existing", "Existing");
  const created = board("b_created", "New board");
  let finishCreate!: (response: Response) => void;
  const creating = new Promise<Response>((resolve) => { finishCreate = resolve; });
  let finishSave!: (response: Response) => void;
  const saving = new Promise<Response>((resolve) => { finishSave = resolve; });
  const saves: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/boards" && init?.method === "POST") return creating;
    if (url === "/api/boards") return Response.json({ boards: [existing] });
    if (url === "/api/saves") {
      saves.push(JSON.parse(String(init?.body)).boardId);
      return saving;
    }
    return new Response(null, { status: 404 });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><SaveButton itemIds={["u_item"]} /></QueryClientProvider>);
  fireEvent.click(screen.getByTestId("save-button"));
  const existingButton = await screen.findByRole("button", { name: "Save to Existing" }) as HTMLButtonElement;
  const createButton = screen.getByTestId("new-board-submit") as HTMLButtonElement;
  fireEvent.change(screen.getByTestId("new-board-title"), { target: { value: created.title } });
  fireEvent.click(createButton);
  await waitFor(() => expect(createButton.disabled).toBe(true));
  expect(existingButton.disabled).toBe(true);
  await act(async () => finishCreate(Response.json({ board: created }, { status: 201 })));
  await waitFor(() => expect(saves).toEqual([created.id]));
  expect(existingButton.disabled).toBe(true);
  fireEvent.change(screen.getByTestId("new-board-title"), { target: { value: "Another board" } });
  expect(createButton.disabled).toBe(true);
  await act(async () => finishSave(Response.json({ saves: [] })));
  await waitFor(() => expect(existingButton.disabled).toBe(false));
  expect(saves).toEqual([created.id]);
});

it("says the boards failed to load, not 'No boards yet', and retries (audit astra-library-kinds-r1-6)", async () => {
  let fail = true;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/boards") return fail ? Response.json({ error: "boom" }, { status: 500 }) : Response.json({ boards: [board("b_one", "One")] });
    return new Response(null, { status: 404 });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><SaveButton itemIds={["u_item"]} /></QueryClientProvider>);
  fireEvent.click(screen.getByTestId("save-button"));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Could not load your boards/));
  expect(screen.queryByText(/No boards yet/)).toBeNull();
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("button", { name: "Save to One" });
});
