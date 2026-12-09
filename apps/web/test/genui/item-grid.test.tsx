/**
 * genui's ItemGrid renders the thread's ResultCard (slice 1Y): one component for panels and the thread. The panel
 * source names item ids only; title and cover come from GET /api/items/:id, and an id that does not resolve shows
 * no card.
 */
import { FIXTURES } from "@stash/schema/fixtures";
import { mediaUrl } from "@stash/schema";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResultCardActionsContext } from "@/agent-ui/thread/actions";
import ChatRenderer, { itemGridProps } from "@/genui/lib/chat/library";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const img = { ...FIXTURES.image, cover: { media: { root: "library" as const, path: "p/a.jpg" }, width: 400, height: 500 } };

describe("ItemGrid", () => {
  it("renders ResultCard for each item that resolves, with the server's title and cover", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url === `/api/items/${encodeURIComponent(img.id)}` ? new Response(JSON.stringify({ item: img }), { status: 200 }) : new Response("{}", { status: 404 }),
      ),
    );
    const place = vi.fn();
    const hover = vi.fn();
    render(
      <ResultCardActionsContext.Provider value={{ place, hover }}>
        <ChatRenderer program={`root = ItemGrid(${JSON.stringify([img.id, "missing_1"])})`} live={false} />
      </ResultCardActionsContext.Provider>,
    );
    const cards = await screen.findAllByTestId("agent-result-card");
    expect(cards.map((c) => c.dataset.itemId)).toEqual([img.id]);
    expect(cards[0]!.getAttribute("aria-label")).toBe(img.title);
    expect(cards[0]!.querySelector("img")?.getAttribute("src")).toBe(mediaUrl(img.cover.media));
    fireEvent.pointerEnter(cards[0]!);
    expect(hover).toHaveBeenCalledWith(expect.objectContaining({ itemId: img.id }));
    fireEvent.click(screen.getByTestId("agent-result-place"));
    expect(place).toHaveBeenCalledWith(expect.objectContaining({ itemId: img.id }));
  });

  it("accepts item ids only", () => {
    expect(itemGridProps.safeParse({ itemIds: ["a"] }).success).toBe(true);
    expect(itemGridProps.safeParse({ itemIds: [] }).success).toBe(false);
    expect(itemGridProps.safeParse({ itemIds: ["<img>"] }).success).toBe(false);
    expect(itemGridProps.safeParse({ itemIds: Array.from({ length: 25 }, (_, i) => `i${i}`) }).success).toBe(false);
    expect(itemGridProps.safeParse({ itemIds: ["a"], cover: "https://evil.example" }).success).toBe(false);
  });
});
