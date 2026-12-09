/**
 * ItemGrid in the chat library (slice 2G): chatProgram accepts `root = ItemGrid([ids])` with checked ids, so an agent
 * answer or panel can be a grid of library items; the grid is the thread's ResultCards with Open, Place and Save.
 */
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResultCardActionsContext } from "@/agent-ui/thread/actions";
import { GeneratedBlock } from "@/genui";
import { chatProgram } from "@/genui/lib/chat/source";

const router = { push: vi.fn(), refresh: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/canvas/main" }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  router.push.mockReset();
});

const img = { ...FIXTURES.image, cover: { media: { root: "library" as const, path: "p/a.jpg" }, width: 400, height: 500 } };
const other = { ...FIXTURES.image, id: "lib_second", title: "Second" };

describe("chatProgram ItemGrid (slice 2G)", () => {
  it("accepts a list of item ids and normalises it", () => {
    expect(chatProgram('root = ItemGrid(["a1", "b_2"])', false)).toBe('root = ItemGrid(["a1","b_2"])');
    expect(chatProgram('  root=ItemGrid( ["lib:x.y-z"] ) ', false)).toBe('root = ItemGrid(["lib:x.y-z"])');
  });

  it.each([
    "root = ItemGrid([])",
    'root = ItemGrid("a1")',
    'root = ItemGrid(["<img src=x>"])',
    'root = ItemGrid(["a"], ["b"])',
    'root = ItemGrid(["a"], "Title")',
    `root = ItemGrid(${JSON.stringify(Array.from({ length: 25 }, (_, i) => `i${i}`))})`,
    'root = ItemGrid(["a"])\nextra = Query("x")',
    'root = ItemGrid(["a"',
  ])("rejects %s", (source) => {
    expect(chatProgram(source, false)).toBeNull();
  });

  it("has no streaming preview for a half-written grid", () => {
    expect(chatProgram('root = ItemGrid(["a1", "b', true)).toBeNull();
    expect(chatProgram('root = ItemGrid(["a1"])', true)).toBe('root = ItemGrid(["a1"])');
  });

  it("renders as result cards with Place, Open, Save and Place all", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === `/api/items/${encodeURIComponent(img.id)}`) return new Response(JSON.stringify({ item: img }), { status: 200 });
        if (url === `/api/items/${other.id}`) return new Response(JSON.stringify({ item: other }), { status: 200 });
        if (url === "/api/boards") return new Response(JSON.stringify({ boards: [] }), { status: 200 });
        return new Response("{}", { status: 404 });
      }),
    );
    const place = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ResultCardActionsContext.Provider value={{ place }}>
          <GeneratedBlock libraryId="chat" version={1} source={`root = ItemGrid(${JSON.stringify([img.id, other.id])})`} />
        </ResultCardActionsContext.Provider>
      </QueryClientProvider>,
    );
    const grid = await screen.findByRole("grid", { name: "Items from the agent" });
    const cards = within(grid).getAllByTestId("agent-result-card");
    expect(cards.map((c) => c.dataset.itemId)).toEqual([img.id, other.id]);
    fireEvent.click(within(cards[0]!).getByTestId("agent-result-open"));
    expect(router.push).toHaveBeenCalledWith(`/i/${encodeURIComponent(img.id)}`, { scroll: false });
    fireEvent.click(within(cards[1]!).getByTestId("agent-result-place"));
    expect(place).toHaveBeenCalledWith(expect.objectContaining({ itemId: other.id }));
    expect(screen.getByTestId("agent-result-place-all")).toBeTruthy();
    fireEvent.click(within(cards[0]!).getByTestId("agent-result-save"));
    expect(await screen.findByTestId("agent-save-picker")).toBeTruthy();
  });
});
