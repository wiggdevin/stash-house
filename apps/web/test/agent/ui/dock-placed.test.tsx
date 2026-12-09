/** Wave 1 integration: the done capsule's "N placed · View" focuses and highlights the placed canvas nodes (dock.md §8). */
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { activityOf } from "@/agent-ui/ChatPanel";
import { __resetAgentStores } from "@/agent-ui/store";
import type { Turn } from "@/agent-ui/thread";
import { renderLayer } from "./layer";
import { controlledBody, json, mockFetch, ndjson } from "./helpers";

// Placements now carry result cards (Open uses the router).
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => "/canvas/main" }));

const focused = () => (document.activeElement as HTMLElement | null)?.dataset.testid;
const tool = (callId: string, name: string, status: "ok" | "error", summary: string) => ({ kind: "tool" as const, callId, name, status, summary, error: null }) as const;

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("activityOf placedIds", () => {
  it("reads node ids from the structured items[].nodeIds of the place_item results that succeeded", () => {
    const placedItem = (nodeId: string) => [{ itemId: `i_${nodeId}`, title: "Web page design", cover: null, nodeIds: [nodeId] }];
    const turns = [
      {
        id: "t1",
        role: "assistant",
        parts: [
          { ...tool("a", "place_item", "ok", "placed on the canvas"), items: placedItem("n_1") },
          tool("b", "search_library", "ok", "3 of 3 items"),
          { ...tool("c", "place_item", "error", "failed"), items: placedItem("n_x") },
          { ...tool("d", "place_item", "ok", "placed on the canvas"), items: placedItem("n_2") },
          tool("e", "place_item", "ok", "placed on the canvas"),
        ],
      },
    ] as unknown as Turn[];
    const a = activityOf(turns);
    expect(a.placed).toBe(3);
    expect(a.placedIds).toEqual(["n_1", "n_2"]);
  });

  it("threads stored before items carried node ids: falls back to the old place_item lines", () => {
    const turns = [
      {
        id: "t1",
        role: "assistant",
        parts: [
          tool("a", "place_item", "ok", "placed node n_1"),
          tool("b", "search_library", "ok", "3 of 3 items"),
          tool("c", "place_item", "error", "placed node n_x"),
          tool("d", "place_item", "ok", "placed node n_2"),
          tool("e", "place_item", "ok", "placed node ?"),
        ],
      },
    ] as unknown as Turn[];
    const a = activityOf(turns);
    expect(a.placed).toBe(3);
    expect(a.placedIds).toEqual(["n_1", "n_2"]);
  });
});

describe("done capsule View", () => {
  it("with placements: focuses and highlights the placed nodes, and the dock rests on the capsule", async () => {
    const body = controlledBody();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    const focusNodes = vi.fn();
    const highlightNodeIds = vi.fn();
    renderLayer({ focusNodes, highlightNodeIds });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    const box = screen.getByTestId("agent-composer");
    fireEvent.change(box, { target: { value: "Place two references" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await act(async () => {
      for (const [id, node] of [
        ["call_1", "n_a"],
        ["call_2", "n_b"],
      ]) {
        body.push(`{"type":"tool_call","callId":"${id}","name":"place_item","input":{}}`);
        body.push(
          `{"type":"tool_result","callId":"${id}","name":"place_item","ok":true,"summary":"placed on the canvas","error":null,"items":[{"itemId":"i_${node}","title":"Ref ${node}","cover":null,"nodeIds":["${node}"]}]}`,
        );
      }
    });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await screen.findByTestId("agent-working");
    await act(async () => {
      body.push('{"type":"done","conversationId":"c_0123456789abcdef0123456789abcdef","answer":"Placed"}');
      body.close();
    });
    const view = await screen.findByTestId("agent-view");
    expect(view.getAttribute("aria-label")).toBe("2 placed. Show them on the canvas");
    fireEvent.click(view);
    expect(focusNodes).toHaveBeenCalledWith(["n_a", "n_b"]);
    expect(highlightNodeIds).toHaveBeenCalledWith(["n_a", "n_b"]);
    await waitFor(() => expect(screen.getByTestId("agent-pill").dataset.kind).toBe("capsule"));
    await waitFor(() => expect(focused()).toBe("agent-dock-toggle"));
  });
});
