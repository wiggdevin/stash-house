/**
 * Save on result cards (slice 2G): Save opens the board picker under the cards; a board saves the item once (one
 * POST /api/saves), the card then reads Saved, and the same board again sends nothing. Esc closes only the picker and
 * focus returns to the card. Save to board saves every card in one request; a typed name makes a new board and saves.
 */
import type { Board, ToolResultItem } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolResultCards } from "@/agent-ui/thread/actions";
import { resetSaved } from "@/agent-ui/thread/saved";
import { json, mockFetch } from "./helpers";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/canvas/main" }));

const board = (id: string, title: string, origin: "user" | "library" = "user"): Board => ({
  id,
  slug: id,
  title,
  description: null,
  cover: null,
  origin,
  parentId: null,
  isPrivate: false,
  itemCount: 0,
  createdAt: null,
  updatedAt: null,
});
const items: ToolResultItem[] = [
  { itemId: "item-a", title: "Blue hour", cover: null },
  { itemId: "item-b", title: "Red", cover: null },
];

function setup(stored: { itemId: string; boardIds: string[] }[] = []) {
  const saves: { boardId: string; itemIds: string[] }[] = [];
  const f = mockFetch({
    "GET /api/saves": (c) => {
      const asked = new URL(c.url, "http://x").searchParams.getAll("itemIds");
      return json({ saved: stored.filter((s) => asked.includes(s.itemId)) });
    },
    "GET /api/boards": () => json({ boards: [board("b_moods", "Moods"), board("b_lib", "Library board", "library")] }),
    "POST /api/boards": (c) => json({ board: board("b_new", (c.body as { title: string }).title) }),
    "POST /api/saves": (c) => {
      const b = c.body as { boardId: string; itemIds: string[] };
      saves.push(b);
      return json({ saves: b.itemIds.map((itemId, i) => ({ id: `s${saves.length}${i}`, boardId: b.boardId, itemId, part: null, order: "a0", note: null, savedAt: "2026-12-08T00:00:00Z" })) });
    },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToolResultCards items={items} label="Results" />
    </QueryClientProvider>,
  );
  return { saves, f };
}

beforeEach(() => resetSaved());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Save on result cards (slice 2G)", () => {
  it("shows Saved after a reload: the cards ask the server which boards hold their items, once per item (review 2z)", async () => {
    const { f } = setup([{ itemId: "item-a", boardIds: ["b_moods"] }]);
    const cards = screen.getAllByTestId("agent-result-card");
    await waitFor(() => expect(within(cards[0]!).getByTestId("agent-result-save").textContent).toBe("Saved"));
    expect(within(cards[1]!).getByTestId("agent-result-save").textContent).toBe("Save");
    const asked = f.find("GET", "/api/saves");
    expect(asked).toHaveLength(1);
    expect(new URL(asked[0]!.url, "http://x").searchParams.getAll("itemIds")).toEqual(["item-a", "item-b"]);
    // The picker asks again for its item, shows the stored board as Saved and sends nothing for it.
    fireEvent.click(within(cards[0]!).getByTestId("agent-result-save"));
    const picker = await screen.findByTestId("agent-save-picker");
    const rows = await within(picker).findAllByTestId("agent-save-board");
    expect(rows[0]!.getAttribute("aria-label")).toBe("Saved to Moods");
    await waitFor(() => expect(f.find("GET", "/api/saves")).toHaveLength(2));
    expect(new URL(f.find("GET", "/api/saves")[1]!.url, "http://x").searchParams.getAll("itemIds")).toEqual(["item-a"]);
    // Another mount of the same items in this tab does not ask again.
    cleanup();
    const again = setup([{ itemId: "item-a", boardIds: ["b_moods"] }]);
    await waitFor(() => expect(within(screen.getAllByTestId("agent-result-card")[0]!).getByTestId("agent-result-save").textContent).toBe("Saved"));
    expect(again.f.find("GET", "/api/saves")).toHaveLength(0);
  });

  it("drops a save removed in another tab when the picker opens (verify N4)", async () => {
    const stored = [{ itemId: "item-a", boardIds: ["b_moods"] }];
    setup(stored);
    const card = screen.getAllByTestId("agent-result-card")[0]!;
    await waitFor(() => expect(within(card).getByTestId("agent-result-save").textContent).toBe("Saved"));
    stored.length = 0; // removed elsewhere
    fireEvent.click(within(card).getByTestId("agent-result-save"));
    const picker = await screen.findByTestId("agent-save-picker");
    await waitFor(async () => expect((await within(picker).findAllByTestId("agent-save-board"))[0]!.getAttribute("aria-label")).not.toBe("Saved to Moods"));
    expect(within(card).getByTestId("agent-result-save").textContent).toBe("Save");
  });

  it("keeps a save made while a refresh was out (verify N4)", async () => {
    const { markSaved, refreshSaved, savedTo } = await import("@/agent-ui/thread/saved");
    const { useSaved } = await import("@/agent-ui/thread/saved");
    let answer!: (rows: { itemId: string; boardIds: string[] }[]) => void;
    const out = refreshSaved(["item-z"], () => new Promise((r) => (answer = r)));
    markSaved("b_new", ["item-z"]);
    answer([]); // the server had not seen the save yet
    await out;
    let map: ReturnType<typeof useSaved> = new Map();
    const Probe = () => ((map = useSaved()), null);
    render(<Probe />);
    expect(savedTo(map, "b_new", ["item-z"])).toBe(true);
  });

  it("saves one card to a user board once, shows Saved, and never repeats the request", async () => {
    const { saves } = setup();
    const card = screen.getAllByTestId("agent-result-card")[0]!;
    fireEvent.click(within(card).getByTestId("agent-result-save"));
    const picker = await screen.findByTestId("agent-save-picker");
    expect(picker.getAttribute("aria-label")).toBe("Save Blue hour to a board");
    // Library boards are read only: only user boards show.
    const rows = await within(picker).findAllByTestId("agent-save-board");
    expect(rows.map((r) => r.dataset.boardTitle)).toEqual(["Moods"]);
    await act(async () => fireEvent.click(rows[0]!));
    await waitFor(() => expect(within(card).getByTestId("agent-result-save").textContent).toBe("Saved"));
    expect(saves).toEqual([{ boardId: "b_moods", itemIds: ["item-a"], part: null }]);
    expect(within(picker).getByRole("status").textContent).toBe("Saved to Moods.");
    expect(rows[0]!.getAttribute("aria-label")).toBe("Saved to Moods");
    // Idempotent: the same board again sends nothing.
    await act(async () => fireEvent.click(rows[0]!));
    expect(saves).toHaveLength(1);
    // The other card is not saved.
    expect(within(screen.getAllByTestId("agent-result-card")[1]!).getByTestId("agent-result-save").textContent).toBe("Save");
  });

  it("Esc closes only the picker and focus goes back to the card", async () => {
    setup();
    const card = screen.getAllByTestId("agent-result-card")[1]!;
    const save = within(card).getByTestId("agent-result-save");
    save.focus();
    fireEvent.click(save);
    const picker = await screen.findByTestId("agent-save-picker");
    await waitFor(() => expect(document.activeElement).toBe(within(picker).getByTestId("agent-save-search")));
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    await act(async () => within(picker).getByTestId("agent-save-search").dispatchEvent(esc));
    document.removeEventListener("keydown", outer);
    expect(document.activeElement).toBe(card);
    expect(outer).not.toHaveBeenCalled();
    // The picker fades out (2Y WARN 13), then leaves the DOM.
    await waitFor(() => expect(screen.queryByTestId("agent-save-picker")).toBeNull());
  });

  it("Save to board saves every card in one request; a typed name makes a new board", async () => {
    const { saves, f } = setup();
    fireEvent.click(screen.getByTestId("agent-result-save-all"));
    const picker = await screen.findByTestId("agent-save-picker");
    expect(picker.getAttribute("aria-label")).toBe("Save 2 items to a board");
    await within(picker).findAllByTestId("agent-save-board");
    fireEvent.change(within(picker).getByTestId("agent-save-search"), { target: { value: "Night" } });
    expect(within(picker).queryAllByTestId("agent-save-board")).toHaveLength(0);
    await act(async () => fireEvent.click(within(picker).getByTestId("agent-save-new")));
    await waitFor(() => expect(saves).toEqual([{ boardId: "b_new", itemIds: ["item-a", "item-b"], part: null }]));
    expect(f.find("POST", "/api/boards")[0]!.body).toEqual({ title: "Night" });
    for (const c of screen.getAllByTestId("agent-result-card")) expect(within(c).getByTestId("agent-result-save").textContent).toBe("Saved");
  });

  it("Enter on the exact name of a board saves to that board and makes no new one (audit 2)", async () => {
    const { saves, f } = setup();
    const card = screen.getAllByTestId("agent-result-card")[0]!;
    fireEvent.click(within(card).getByTestId("agent-result-save"));
    const picker = await screen.findByTestId("agent-save-picker");
    await within(picker).findAllByTestId("agent-save-board");
    const search = within(picker).getByTestId("agent-save-search");
    fireEvent.change(search, { target: { value: "moods " } });
    expect(within(picker).queryByTestId("agent-save-new")).toBeNull();
    // One text input and no submit button: Enter submits the form.
    await act(async () => fireEvent.submit(search.closest("form")!));
    await waitFor(() => expect(saves).toEqual([{ boardId: "b_moods", itemIds: ["item-a"], part: null }]));
    expect(f.find("POST", "/api/boards")).toHaveLength(0);
  });

  it("a failed save says so and leaves the card unsaved", async () => {
    mockFetch({ "GET /api/boards": () => json({ boards: [board("b_moods", "Moods")] }), "POST /api/saves": () => json({ error: "db locked" }, 500) });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToolResultCards items={items} label="Results" />
      </QueryClientProvider>,
    );
    fireEvent.click(within(screen.getAllByTestId("agent-result-card")[0]!).getByTestId("agent-result-save"));
    const row = await screen.findByTestId("agent-save-board");
    await act(async () => fireEvent.click(row));
    await waitFor(() => expect(within(screen.getByTestId("agent-save-picker")).getByRole("status").textContent).toMatch(/Could not save to Moods/));
    expect(within(screen.getAllByTestId("agent-result-card")[0]!).getByTestId("agent-result-save").textContent).toBe("Save");
  });
  it("brings the whole picker into view when it opens, then focuses its search without a second scroll", async () => {
    const calls: Element[] = [];
    const spy = vi.fn(function (this: Element, _opts?: ScrollIntoViewOptions) {
      calls.push(this);
    });
    Element.prototype.scrollIntoView = spy as unknown as Element["scrollIntoView"];
    setup();
    fireEvent.click(screen.getAllByTestId("agent-result-save")[0]!);
    const picker = await screen.findByTestId("agent-save-picker");
    expect(calls).toContain(picker);
    expect(spy.mock.calls[0]![0]).toEqual({ block: "nearest", behavior: "smooth" });
    expect(document.activeElement).toBe(within(picker).getByTestId("agent-save-search"));
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });
});
