import { createCanvasDoc, listItemNodes } from "@stash/doc";
import type { Board, ChatEvent, ToolResultItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Part, repeatedPlacements } from "@/agent-ui/ChatPanel";
import { draftState } from "@/agent-ui/drafts";
import { __resetAgentStores } from "@/agent-ui/store";
import { turnsFromMessages, type TurnPart } from "@/agent-ui/thread";
import { ResultCard } from "@/agent-ui/thread/ResultCard";
import { ResultCards } from "@/agent-ui/thread/ResultCards";
import { ResultCardActionsContext, ToolResultCards } from "@/agent-ui/thread/actions";
import { markSaved, refreshSaved, resetSaved, savedTo, useSaved } from "@/agent-ui/thread/saved";
import { CONV, controlledBody, json, mockFetch, ndjson } from "./helpers";
import { node, renderLayer } from "./layer";

const router = { push: vi.fn(), refresh: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/canvas/main" }));

const img = FIXTURES.image;
const items: ToolResultItem[] = [
  { itemId: img.id, title: "Blue hour", cover: { root: "library", path: "p/a.jpg" } },
  { itemId: "item-b", title: "Red", cover: null, nodeIds: ["n_gone"] },
];
const call: ChatEvent = { type: "tool_call", callId: "k1", name: "search_library", input: { q: "blue" } };
const result: ChatEvent = { type: "tool_result", callId: "k1", name: "search_library", ok: true, summary: "2 of 2 items", error: null, items };
const item = (n: number) => ({ itemId: `i${n}`, title: `Item ${n}`, cover: null });
const board = (id: string, title: string, origin: "user" | "library" = "user"): Board => ({
  id, slug: id, title, description: null, cover: null, origin, parentId: null, isPrivate: false, itemCount: 0, createdAt: null, updatedAt: null,
});

beforeEach(() => {
  __resetAgentStores();
  resetSaved();
  router.push.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("result cards in the canvas dock and replay", () => {
  async function startRun(extra: Record<string, unknown> = {}, layerProps: Parameters<typeof renderLayer>[0] = {}) {
    const body = controlledBody();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body), ...extra });
    renderLayer(layerProps);
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const box = await screen.findByTestId("agent-composer");
    fireEvent.change(box, { target: { value: "find blue" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await act(async () => {
      body.push(JSON.stringify(call));
      body.push(JSON.stringify(result));
    });
    return body;
  }

  it("renders under tool line; hover, Open, Place (local-user op), hover-after-place, and Place error work", async () => {
    const doc = createCanvasDoc();
    const origins: unknown[] = [];
    doc.on("afterTransaction", (t) => origins.push(t.origin));
    const highlightNodeIds = vi.fn();
    // The run found a made picture that is not in the library yet: the page learns that only when it is placed.
    const unsaved = { ...img, provenance: { ...img.provenance, generation: { jobId: "g_1", mode: "generate", provider: "mock", model: "m", prompt: "p", sourceItemIds: [], canvasId: null, draft: true } } };
    const body = await startRun({ [`GET /api/items/${img.id}`]: () => json({ item: unsaved }), [`POST /api/items/${img.id}/keep`]: () => json({ item: img }) }, { doc, highlightNodeIds, nodes: [node("n_b", { itemId: "item-b" }), node("n_other")] });

    const grid = await screen.findByTestId("agent-result-cards");
    expect(grid.parentElement?.parentElement?.querySelector('[data-testid="agent-tool-line"]')?.getAttribute("data-tool")).toBe("search_library");
    const cards = within(grid).getAllByTestId("agent-result-card");
    expect(cards.map((c) => c.dataset.itemId)).toEqual([img.id, "item-b"]);
    expect([cards[0]!.querySelector("img")?.getAttribute("src"), cards[0]!.querySelector("img")?.dataset.original]).toEqual(["/media/library/p/a.jpg?w=640", "/media/library/p/a.jpg"]);
    expect(cards[1]!.querySelector("img")).toBeNull();

    fireEvent.pointerEnter(cards[1]!);
    expect(highlightNodeIds).toHaveBeenLastCalledWith(["n_b"]);
    fireEvent.pointerLeave(cards[1]!);
    expect(highlightNodeIds).toHaveBeenLastCalledWith([]);
    fireEvent.click(within(cards[0]!).getByTestId("agent-result-open"));
    expect(router.push).toHaveBeenCalledWith(`/i/${encodeURIComponent(img.id)}`, { scroll: false });

    // Place while hovered highlights newly placed node; placing after leave does not force highlight
    fireEvent.pointerEnter(cards[0]!);
    fireEvent.click(within(cards[0]!).getByTestId("agent-result-place"));
    await waitFor(() => expect(listItemNodes(doc).map((n) => n.itemId)).toEqual([img.id]));
    expect(origins.filter(Boolean)).toEqual(["local-user"]);
    await waitFor(() => expect(draftState(img.id)).toBe("kept"));
    await waitFor(() => expect(highlightNodeIds).toHaveBeenLastCalledWith([listItemNodes(doc)[0]!.id]));
    fireEvent.pointerLeave(cards[0]!);
    highlightNodeIds.mockClear();
    fireEvent.click(within(cards[0]!).getByTestId("agent-result-place"));
    await waitFor(() => expect(listItemNodes(doc)).toHaveLength(2));
    expect(highlightNodeIds).not.toHaveBeenCalled();
    await act(async () => { body.push(`{"type":"done","conversationId":"${CONV}","answer":"Found two."}`); body.close(); });
    cleanup();
    __resetAgentStores();

    await startRun();
    fireEvent.click(within((await screen.findAllByTestId("agent-result-card"))[0]!).getByTestId("agent-result-place"));
    expect((await screen.findByTestId("agent-result-error")).textContent).toMatch(/^Could not place Blue hour/);
  });

  it("replays from stored events, hides failed/empty/repeated placement cards, and handles Place all", async () => {
    const [, turn] = turnsFromMessages([
      { id: "m1", conversationId: CONV, role: "user", text: "find", events: [], context: null, createdAt: "x" },
      { id: "m2", conversationId: CONV, role: "assistant", text: "Found.", events: [call, result], context: null, createdAt: "x" },
    ]);
    render(<Part part={(turn as Extract<typeof turn, { role: "assistant" }>).parts.find((p) => p.kind === "tool")!} live={false} />);
    expect(screen.getAllByTestId("agent-result-card").map((c) => c.dataset.itemId)).toEqual([img.id, "item-b"]);
    cleanup();

    render(<Part part={{ kind: "tool", callId: "x", name: "search_library", status: "ok", summary: "2", error: null }} live={false} />);
    render(<Part part={{ kind: "tool", callId: "y", name: "search_library", status: "error", summary: "", error: "failed", items }} live={false} />);
    expect(screen.queryByTestId("agent-result-cards")).toBeNull();

    type ToolPart = Extract<TurnPart, { kind: "tool" }>;
    const t = (name: ToolPart["name"], itms: ToolPart["items"], callId: string): ToolPart => ({ kind: "tool", callId, name, status: "ok", summary: "", error: null, items: itms });
    const parts: TurnPart[] = [t("search_library", [item(1), item(2)], "s"), t("place_item", [{ ...item(1), nodeIds: ["n1"] }], "p1"), t("place_item", [item(9)], "p2")];
    expect([...repeatedPlacements(parts)]).toEqual([1]);
    cleanup();
    render(<Part part={parts[1]!} live={false} hideCards />);
    expect(screen.getByTestId("agent-tool-line")).toBeTruthy();
    expect(screen.queryByTestId("agent-result-cards")).toBeNull();
    cleanup();

    // Place all stops at first error; hidden for single item or without place handler
    const placed: string[] = [];
    const place = vi.fn(async (c: { itemId: string }) => { if (c.itemId === "i3") throw new Error("gone"); placed.push(c.itemId); });
    const { rerender } = render(<ResultCardActionsContext.Provider value={{ place }}><ToolResultCards items={[item(1), item(2), item(3), item(4)]} label="Results" /></ResultCardActionsContext.Provider>);
    await act(async () => fireEvent.click(screen.getByTestId("agent-result-place-all")));
    expect(placed).toEqual(["i1", "i2"]);
    expect((await screen.findByTestId("agent-result-error")).textContent).toContain("Could not place Item 3");
    rerender(<ResultCardActionsContext.Provider value={{ place }}><ToolResultCards items={[item(1)]} label="Results" /></ResultCardActionsContext.Provider>);
    expect(screen.queryByTestId("agent-result-place-all")).toBeNull();
    rerender(<ToolResultCards items={[item(1), item(2)]} label="Results" />);
    expect(screen.queryByTestId("agent-result-place-all")).toBeNull();
  });
});

describe("result cards layout, touch grid, narrow wrap, and ItemGrid placeholder", () => {
  const coarse = () => vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(pointer: coarse)", media: q, addEventListener() {}, removeEventListener() {} }));
  const width = (w: number) => vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(w);

  it("uses two columns for both pointer types, including keyboard movement and loading", async () => {
    width(336);
    const { rerender } = render(<ResultCards items={[item(1), item(2), item(3), item(4)]} reduced onOpen={() => {}} onPlace={() => {}} />);
    expect(screen.getAllByRole("row")).toHaveLength(2);
    const fineCards = screen.getAllByTestId("agent-result-card");
    fireEvent.keyDown(fineCards[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(fineCards[2]);
    expect(screen.getAllByTestId("agent-result-open")[0]!.parentElement!.className).toContain("pointer-coarse:opacity-100");
    cleanup();

    coarse();
    width(336);
    render(<ResultCards items={[item(1), item(2), item(3), item(4)]} reduced onOpen={() => {}} />);
    expect(screen.getAllByRole("row").map((r) => /\bgrid-cols-2\b/.test(r.className))).toEqual([true, true]);
    const cards = screen.getAllByTestId("agent-result-card");
    cards[0]!.focus();
    fireEvent.keyDown(cards[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(cards[2]);
    cleanup();

    render(<ResultCard item={{ itemId: "item-a", title: "Blue hour", cover: null }} onPlace={() => {}} onOpen={() => {}} onSave={() => {}} />);
    expect(screen.getByTestId("agent-result-place").parentElement!.className.split(" ")).toEqual(expect.arrayContaining(["flex", "flex-wrap"]));
    for (const id of ["agent-result-place", "agent-result-open", "agent-result-save"])
      expect(screen.getByTestId(id).className.split(" ")).toEqual(expect.arrayContaining(["min-w-11", "max-sm:min-h-11"]));
    cleanup();

    const { ItemGridCards } = await import("@/genui/lib/chat/library");
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    render(<ItemGridCards itemIds={["a", "b", "c", "d"]} />);
    const loading = screen.getByTestId("genui-item-grid-loading");
    expect(loading.className).toMatch(/\bgrid-cols-2\b/);
    expect(loading.querySelectorAll(".aspect-square")).toHaveLength(4);
    expect(loading.querySelector(".col-span-full")).toBeTruthy();
    void rerender;
  });
});

describe("Save on result cards", () => {
  const saveItems: ToolResultItem[] = [{ itemId: "item-a", title: "Blue hour", cover: null }, { itemId: "item-b", title: "Red", cover: null }];
  function setup(stored: { itemId: string; boardIds: string[] }[] = [], failSave = false) {
    const saves: { boardId: string; itemIds: string[] }[] = [];
    const f = mockFetch({
      "GET /api/saves": (c) => json({ saved: stored.filter((s) => new URL(c.url, "http://x").searchParams.getAll("itemIds").includes(s.itemId)) }),
      "GET /api/boards": () => json({ boards: [board("b_moods", "Moods"), board("b_lib", "Library board", "library")] }),
      "POST /api/boards": (c) => json({ board: board("b_new", (c.body as { title: string }).title) }),
      "POST /api/saves": (c) => {
        if (failSave) return json({ error: "db locked" }, 500);
        const b = c.body as { boardId: string; itemIds: string[] };
        saves.push(b);
        return json({ saves: b.itemIds.map((itemId, i) => ({ id: `s${saves.length}${i}`, boardId: b.boardId, itemId, part: null, order: "a0", note: null, savedAt: "2026-12-08T00:00:00Z" })) });
      },
    });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ToolResultCards items={saveItems} label="Results" /></QueryClientProvider>);
    return { saves, f };
  }

  it("loads saved state once per item, refreshes on picker open, drops external removals, and preserves concurrent markSaved", async () => {
    const stored = [{ itemId: "item-a", boardIds: ["b_moods"] }];
    const { f } = setup(stored);
    const cards = screen.getAllByTestId("agent-result-card");
    await waitFor(() => expect(within(cards[0]!).getByTestId("agent-result-save").textContent).toBe("Saved"));
    const done = within(cards[0]!).getByTestId("agent-result-save");
    expect([done.dataset.saved, !!done.querySelector("svg"), done.classList.contains("bg-white")]).toEqual(["true", true, false]);
    expect(within(cards[1]!).getByTestId("agent-result-save").textContent).toBe("Save");
    expect(f.find("GET", "/api/saves")).toHaveLength(1);
    fireEvent.click(within(cards[0]!).getByTestId("agent-result-save"));
    const picker = await screen.findByTestId("agent-save-picker");
    expect((await within(picker).findAllByTestId("agent-save-board"))[0]!.getAttribute("aria-label")).toBe("Saved to Moods");
    await waitFor(() => expect(f.find("GET", "/api/saves")).toHaveLength(2));
    cleanup();
    const again = setup(stored);
    await waitFor(() => expect(within(screen.getAllByTestId("agent-result-card")[0]!).getByTestId("agent-result-save").textContent).toBe("Saved"));
    expect(again.f.find("GET", "/api/saves")).toHaveLength(0);
    stored.length = 0;
    fireEvent.click(within(screen.getAllByTestId("agent-result-card")[0]!).getByTestId("agent-result-save"));
    await waitFor(async () => expect((await within(screen.getByTestId("agent-save-picker")).findAllByTestId("agent-save-board"))[0]!.getAttribute("aria-label")).not.toBe("Saved to Moods"));
    expect(within(screen.getAllByTestId("agent-result-card")[0]!).getByTestId("agent-result-save").textContent).toBe("Save");
    cleanup();

    let answer!: (rows: { itemId: string; boardIds: string[] }[]) => void;
    const out = refreshSaved(["item-z"], () => new Promise((r) => (answer = r)));
    markSaved("b_new", ["item-z"]);
    answer([]);
    await out;
    let map: ReturnType<typeof useSaved> = new Map();
    const Probe = () => ((map = useSaved()), null);
    render(<Probe />);
    expect(savedTo(map, "b_new", ["item-z"])).toBe(true);
  });

  it("saves once idempotently, handles Esc + scrollIntoView, Save all + new board, exact-match Enter, and save failure", async () => {
    const calls: Element[] = [];
    const spy = vi.fn(function (this: Element, _opts?: ScrollIntoViewOptions) { calls.push(this); });
    Element.prototype.scrollIntoView = spy as unknown as Element["scrollIntoView"];
    const { saves, f } = setup();
    const card0 = screen.getAllByTestId("agent-result-card")[0]!;
    const save0 = within(card0).getByTestId("agent-result-save");
    save0.focus();
    fireEvent.click(save0);
    const picker = await screen.findByTestId("agent-save-picker");
    expect(calls).toContain(picker);
    expect(spy.mock.calls[0]![0]).toEqual({ block: "nearest", behavior: "smooth" });
    expect(document.activeElement).toBe(within(picker).getByTestId("agent-save-search"));
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;

    const rows = await within(picker).findAllByTestId("agent-save-board");
    expect(rows.map((r) => r.dataset.boardTitle)).toEqual(["Moods"]);
    await act(async () => fireEvent.click(rows[0]!));
    await waitFor(() => expect(within(card0).getByTestId("agent-result-save").textContent).toBe("Saved"));
    await act(async () => fireEvent.click(rows[0]!));
    expect(saves).toEqual([{ boardId: "b_moods", itemIds: ["item-a"], part: null }]);

    // Esc closes only picker and returns focus to card
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    await act(async () => within(picker).getByTestId("agent-save-search").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    document.removeEventListener("keydown", outer);
    expect(document.activeElement).toBe(card0);
    expect(outer).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId("agent-save-picker")).toBeNull());

    // Enter on exact board name saves without creating a new board
    const card1 = screen.getAllByTestId("agent-result-card")[1]!;
    fireEvent.click(within(card1).getByTestId("agent-result-save"));
    const p2 = await screen.findByTestId("agent-save-picker");
    await within(p2).findAllByTestId("agent-save-board");
    const search = within(p2).getByTestId("agent-save-search");
    fireEvent.change(search, { target: { value: "moods " } });
    expect(within(p2).queryByTestId("agent-save-new")).toBeNull();
    await act(async () => fireEvent.submit(search.closest("form")!));
    await waitFor(() => expect(saves).toHaveLength(2));
    expect(f.find("POST", "/api/boards")).toHaveLength(0);

    // Save all + typed name makes a new board
    fireEvent.click(screen.getByTestId("agent-result-save-all"));
    const p3 = await screen.findByTestId("agent-save-picker");
    await within(p3).findAllByTestId("agent-save-board");
    fireEvent.change(within(p3).getByTestId("agent-save-search"), { target: { value: "Night" } });
    await act(async () => fireEvent.click(within(p3).getByTestId("agent-save-new")));
    await waitFor(() => expect(saves.at(-1)).toEqual({ boardId: "b_new", itemIds: ["item-a", "item-b"], part: null }));
    expect(f.find("POST", "/api/boards")[0]!.body).toEqual({ title: "Night" });
    cleanup();
    resetSaved();

    setup([], true);
    fireEvent.click(within(screen.getAllByTestId("agent-result-card")[0]!).getByTestId("agent-result-save"));
    await act(async () => fireEvent.click(await screen.findByTestId("agent-save-board")));
    await waitFor(() => expect(within(screen.getByTestId("agent-save-picker")).getByRole("alert").textContent).toMatch(/Could not save to Moods/));
    expect(within(screen.getAllByTestId("agent-result-card")[0]!).getByTestId("agent-result-save").textContent).toBe("Save");
  });
});
