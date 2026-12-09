/**
 * Result cards in the thread (slice 1Y; dock.md §4, §8): a tool_result with `items` shows ResultCards under its tool
 * line, live and when a stored conversation is replayed. Place puts the item on this canvas as a local-user op, Open
 * goes to /i/<id>, hover outlines the canvas nodes that show the item (live ones only), leave clears it.
 */
import { FIXTURES } from "@stash/schema/fixtures";
import type { ChatEvent, ToolResultItem } from "@stash/schema";
import { listItemNodes } from "@stash/doc";
import { createCanvasDoc } from "@stash/doc";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Part } from "@/agent-ui/ChatPanel";
import { __resetAgentStores } from "@/agent-ui/store";
import { turnsFromMessages } from "@/agent-ui/thread";
import { controlledBody, json, mockFetch, ndjson } from "./helpers";
import { node, renderLayer } from "./layer";

const router = { push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/canvas/main" }));

const CONV = "c_0123456789abcdef0123456789abcdef";
const img = FIXTURES.image;
const items: ToolResultItem[] = [
  { itemId: img.id, title: "Blue hour", cover: { root: "library", path: "p/a.jpg" } },
  { itemId: "item-b", title: "Red", cover: null, nodeIds: ["n_gone"] },
];
const call: ChatEvent = { type: "tool_call", callId: "k1", name: "search_library", input: { q: "blue" } };
const result: ChatEvent = { type: "tool_result", callId: "k1", name: "search_library", ok: true, summary: "2 of 2 items", error: null, items };

beforeEach(() => {
  __resetAgentStores();
  router.push.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("result cards in the canvas dock", () => {
  it("render under the tool line on a live run; Place, Open and hover work", async () => {
    const body = controlledBody();
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/agent/chat": () => ndjson(body.body),
      [`GET /api/items/${img.id}`]: () => json({ item: img }),
    });
    const doc = createCanvasDoc();
    const origins: unknown[] = [];
    doc.on("afterTransaction", (t) => origins.push(t.origin));
    const highlightNodeIds = vi.fn();
    renderLayer({ doc, highlightNodeIds, nodes: [node("n_b", { itemId: "item-b" }), node("n_other")] });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    const box = screen.getByTestId("agent-composer");
    fireEvent.change(box, { target: { value: "find three blue images" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await act(async () => {
      body.push(JSON.stringify(call));
      body.push(JSON.stringify(result));
    });

    const grid = await screen.findByTestId("agent-result-cards");
    // Under the tool line, in the same block.
    expect(grid.parentElement?.parentElement?.querySelector('[data-testid="agent-tool-line"]')?.getAttribute("data-tool")).toBe("search_library");
    const cards = within(grid).getAllByTestId("agent-result-card");
    expect(cards.map((c) => c.dataset.itemId)).toEqual([img.id, "item-b"]);
    expect(cards[0]!.querySelector("img")?.getAttribute("src")).toBe("/media/library/p/a.jpg");
    expect(cards[1]!.querySelector("img")).toBeNull();

    // Hover: the item's live nodes (a stale stored node id is dropped); leave clears.
    fireEvent.pointerEnter(cards[1]!);
    expect(highlightNodeIds).toHaveBeenLastCalledWith(["n_b"]);
    fireEvent.pointerLeave(cards[1]!);
    expect(highlightNodeIds).toHaveBeenLastCalledWith([]);

    // Open: the item route, like a grid tile.
    fireEvent.click(within(cards[0]!).getByTestId("agent-result-open"));
    expect(router.push).toHaveBeenCalledWith(`/i/${encodeURIComponent(img.id)}`, { scroll: false });

    // Place: one local-user op on this doc.
    fireEvent.click(within(cards[0]!).getByTestId("agent-result-place"));
    await waitFor(() => expect(listItemNodes(doc).map((n) => n.itemId)).toEqual([img.id]));
    expect(origins.filter((o) => o !== null && o !== undefined)).toEqual(["local-user"]);
    await act(async () => {
      body.push(`{"type":"done","conversationId":"${CONV}","answer":"Found two."}`);
      body.close();
    });
  });

  it("Place while the pointer stays on the card outlines the node it just placed (review 1z integrator note)", async () => {
    const body = controlledBody();
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/agent/chat": () => ndjson(body.body),
      [`GET /api/items/${img.id}`]: () => json({ item: img }),
    });
    const doc = createCanvasDoc();
    const highlightNodeIds = vi.fn();
    renderLayer({ doc, highlightNodeIds, nodes: [] });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    const box = screen.getByTestId("agent-composer");
    fireEvent.change(box, { target: { value: "find three blue images" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await act(async () => {
      body.push(JSON.stringify(call));
      body.push(JSON.stringify(result));
    });
    const card = within(await screen.findByTestId("agent-result-cards")).getAllByTestId("agent-result-card")[0]!;
    fireEvent.pointerEnter(card);
    expect(highlightNodeIds).toHaveBeenLastCalledWith([]); // nothing on the canvas yet
    // A click on the canvas side clears highlights; the placed node must still light up while the pointer stays.
    fireEvent.click(within(card).getByTestId("agent-result-place"));
    await waitFor(() => expect(listItemNodes(doc)).toHaveLength(1));
    const placed = listItemNodes(doc)[0]!.id;
    await waitFor(() => expect(highlightNodeIds).toHaveBeenLastCalledWith([placed]));
    fireEvent.pointerLeave(card);
    expect(highlightNodeIds).toHaveBeenLastCalledWith([]);
    // Placed after the pointer left: no highlight is forced back on.
    highlightNodeIds.mockClear();
    fireEvent.click(within(card).getByTestId("agent-result-place"));
    await waitFor(() => expect(listItemNodes(doc)).toHaveLength(2));
    expect(highlightNodeIds).not.toHaveBeenCalled();
    await act(async () => {
      body.push(`{"type":"done","conversationId":"${CONV}","answer":"Found two."}`);
      body.close();
    });
  });

  it("show the error under the cards when Place fails", async () => {
    const body = controlledBody();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const box = await screen.findByTestId("agent-composer");
    fireEvent.change(box, { target: { value: "find" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await act(async () => {
      body.push(JSON.stringify(call));
      body.push(JSON.stringify(result));
    });
    const [card] = await screen.findAllByTestId("agent-result-card");
    fireEvent.click(within(card!).getByTestId("agent-result-place"));
    expect((await screen.findByTestId("agent-result-error")).textContent).toMatch(/^Could not place Blue hour/);
  });
});

describe("result cards on a replayed thread", () => {
  it("rebuild from stored events", () => {
    const [, turn] = turnsFromMessages([
      { id: "m1", conversationId: CONV, role: "user", text: "find", events: [], context: null, createdAt: "x" },
      { id: "m2", conversationId: CONV, role: "assistant", text: "Found two.", events: [call, result], context: null, createdAt: "x" },
    ]);
    const tool = turn!.role === "assistant" ? turn!.parts.find((p) => p.kind === "tool")! : null;
    render(<Part part={tool!} live={false} />);
    expect(screen.getAllByTestId("agent-result-card").map((c) => c.dataset.itemId)).toEqual([img.id, "item-b"]);
  });

  it("show no cards for a failed tool or an old event without items", () => {
    const { container } = render(<Part part={{ kind: "tool", callId: "x", name: "search_library", status: "ok", summary: "2 of 2 items", error: null }} live={false} />);
    expect(container.querySelector('[data-testid="agent-result-cards"]')).toBeNull();
    render(<Part part={{ kind: "tool", callId: "y", name: "search_library", status: "error", summary: "", error: "failed", items }} live={false} />);
    expect(screen.queryByTestId("agent-result-cards")).toBeNull();
  });
});
