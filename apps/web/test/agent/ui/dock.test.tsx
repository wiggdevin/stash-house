import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openCanvasChat } from "@/agent-ui/dock/canvas-draft";
import { __resetAgentStores } from "@/agent-ui/store";
import { node, renderLayer } from "./layer";
import { CONV, controlledBody, fixture, json, mockFetch, ndjson } from "./helpers";

const openDock = () => fireEvent.click(screen.getByTestId("agent-dock-toggle"));
const send = (text: string) => {
  const box = screen.getByTestId("agent-composer");
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
};

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("canvas chat dock", () => {
  it("fetches nothing until opened, then lists this canvas's conversations", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () =>
        json({ conversations: [{ id: CONV, scope: "canvas:main", title: "Moodboard pass", createdAt: "2026-12-07T09:00:00Z", updatedAt: "2026-12-07T09:05:00Z" }] }),
    });
    renderLayer();
    expect(f.calls).toHaveLength(0);
    expect(screen.queryByTestId("agent-dock")).toBeNull();
    openDock();
    const dock = await screen.findByTestId("agent-dock");
    expect(dock.getAttribute("aria-label")).toBe("Agent chat");
    expect(f.calls[0]!.url).toBe("/api/agent/conversations?scope=canvas%3Amain");
    // Dock v2: the focus view is the composer and tray; Expand shows the thread with the past conversations.
    fireEvent.click(within(dock).getByTestId("agent-expand"));
    expect(await within(dock).findByText("Moodboard pass")).toBeTruthy();
    for (const b of dock.querySelectorAll("button, textarea, select, input")) {
      const name = b.getAttribute("aria-label") || b.textContent?.trim() || (b.id && dock.querySelector(`label[for="${b.id}"]`)?.textContent);
      expect(name, b.outerHTML.slice(0, 80)).toBeTruthy();
    }
  });

  it.each([0, 56])("streams deltas, tool summaries, cards and the answer with a %ipx bottom inset", async (railHeight) => {
    const body = controlledBody();
    const f = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    const nodes = [node("n1"), node("n2", { itemKind: "font-family" }), node("ph", { genStatus: "in_progress", itemId: "u_x" })];
    renderLayer({ nodes, selectedNodeIds: ["n1", "n2", "ph"], viewport: { x: 10, y: 20, zoom: 0.5 }, railHeight });
    openDock();
    await screen.findByTestId("agent-dock");
    send("What is selected?");

    const lines = fixture("chat-run.ndjson").trim().split("\n");
    await act(async () => {
      for (const l of lines.slice(0, 4)) body.push(l); // start, tools, two deltas
    });
    await waitFor(() => expect(screen.getByTestId("agent-answer").textContent).toBe("Looking at your selection."));
    expect(screen.getByTestId("agent-answer").dataset.open).toBe("true");
    expect(screen.getByTestId("agent-stop")).toBeTruthy();

    await act(async () => {
      for (const l of lines.slice(4)) body.push(l);
      body.close();
    });
    await waitFor(() => expect(screen.getByTestId("agent-turn-assistant").dataset.status).toBe("done"));

    const toolLines = screen.getAllByTestId("agent-tool-line");
    expect(toolLines.map((l) => l.textContent)).toEqual([
      "Done:Read selection2 nodes, 2 items",
      "Done:Search library12 results",
      "Done:Remix imagejob started, placeholder placed",
    ]);
    expect(document.body.textContent).not.toContain("RAW_INPUT_MUST_NOT_SHOW");
    expect(document.body.textContent).not.toContain("{");
    expect(screen.getByTestId("agent-estimate-card").textContent).toContain("1 credit · 3 of 20 spent today");
    expect(within(screen.getByTestId("agent-estimate-card")).getByTestId("rights-chip").dataset.rights).toBe("educational");
    expect(screen.getByTestId("agent-generation-card").dataset.status).toBe("success");
    expect(screen.getByTestId("agent-generation-open").getAttribute("href")).toBe("/i/u_00112233445566778899aabbccddeeff");
    const answers = screen.getAllByTestId("agent-answer");
    expect(answers).toHaveLength(2);
    expect(answers[1]!.textContent).toBe("Done: I remixed Blue hour at dusk.");
    expect(answers[1]!.querySelector("strong")?.textContent).toBe("Blue hour");
    expect(screen.getByTestId("agent-send")).toBeTruthy();

    // The request carried the send-time context: selected nodes, their item ids (placeholders left out), the viewport.
    const req = f.find("POST", "/api/agent/chat")[0]!.body as Record<string, unknown>;
    expect(req).toEqual({
      scope: { type: "canvas", canvasId: "main" },
      message: "What is selected?",
      model: "claude-opus-5-5",
      context: {
        surface: "canvas",
        selectedNodeIds: ["n1", "n2", "ph"],
        itemIds: ["item-n1", "item-n2"],
        viewport: { x: 10, y: 20, zoom: 0.5 },
        // The visible band (slice 2G request b): jsdom's 1024×768 window less the 24px margin, in world units at zoom 0.5.
        // jsdom lays nothing out, so the dock panel rect is empty and takes no room.
        visible: { x: 28, y: 8, width: 1952, height: 1440 - railHeight / 0.5 },
      },
    });
  });

  it("Stop aborts the fetch and leaves the dock idle", async () => {
    const body = controlledBody();
    const f = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    send("Long task");
    await act(async () => body.push('{"type":"text_delta","text":"Working"}'));
    await screen.findByText("Working");
    fireEvent.click(screen.getByTestId("agent-stop"));
    await waitFor(() => expect(screen.queryByTestId("agent-stop")).toBeNull());
    expect(f.find("POST", "/api/agent/chat")[0]!.signal?.aborted).toBe(true);
    await waitFor(() => expect(body.cancelled).toBe(true));
    expect(screen.getByTestId("agent-turn-assistant").dataset.status).toBe("stopped");
    expect(screen.getByTestId("agent-turn-error").textContent).toBe("Stopped.");
    expect(screen.getByTestId("agent-send")).toBeTruthy();
  });

  it.each(["Stopped", "Reply failed"])("audit 7: the minimized capsule says %s and can reopen the thread", async (outcome) => {
    const body = controlledBody();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    renderLayer();
    openDock();
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.thread).toBe("empty"));
    send("Long task");
    await act(async () => body.push(JSON.stringify({ type: "start", conversationId: CONV, runId: "r_1", model: "claude-sonnet-5-5" })));
    fireEvent.click(await screen.findByTestId("agent-dock-close"));
    if (outcome === "Stopped") fireEvent.click(await screen.findByTestId("agent-stop"));
    else await act(async () => {
      body.push(JSON.stringify({ type: "error", code: "agent_error", message: "Agent exited." }));
      body.close();
    });
    const view = await screen.findByTestId("agent-view");
    expect(view.textContent).toBe(`${outcome} · View`);
    fireEvent.click(view);
    expect((await screen.findByTestId("agent-turn-error")).textContent).toBe(outcome === "Stopped" ? "Stopped." : "Agent exited.");
  });

  // Neon review BLOCK 2: no Spend switch; a message never asks for generation (the estimate card's Run does).
  it("sends the chosen model, the conversation id after start, and never allowGeneration", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/agent/chat": () => ndjson(fixture("chat-error.ndjson")),
    });
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    expect(screen.queryByTestId("agent-allow-generation")).toBeNull();
    fireEvent.change(screen.getByTestId("agent-model"), { target: { value: "claude-sonnet-5-5" } });
    send("Make three variations");
    await waitFor(() => expect(screen.getByTestId("agent-turn-error").textContent).toBe("The agent took too long and was stopped."));
    send("Again");
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(2));
    const [first, second] = f.find("POST", "/api/agent/chat").map((c) => c.body as Record<string, unknown>);
    expect(first).toMatchObject({ model: "claude-sonnet-5-5" });
    expect(first).not.toHaveProperty("conversationId");
    expect(first).not.toHaveProperty("allowGeneration");
    expect(second).not.toHaveProperty("allowGeneration");
    expect(second).toMatchObject({ model: "claude-sonnet-5-5", conversationId: CONV });
  });

  it("shows a quiet note when the chat route is not built yet (501)", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ error: "not implemented yet (Agent-A)" }, 501),
      "POST /api/agent/chat": () => json({ error: "not implemented yet (Agent-A)" }, 501),
    });
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    send("hello");
    await waitFor(() => expect(screen.getByTestId("agent-turn-error").textContent).toBe("The agent is not available yet."));
    fireEvent.click(screen.getByTestId("agent-history"));
    expect((await screen.findByTestId("agent-history-empty")).textContent).toBe("Chat history is not available yet.");
  });

  it("Escape in the dock closes it and returns focus to the toggle", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("agent-composer")));
    fireEvent.keyDown(screen.getByTestId("agent-composer"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("agent-dock")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("agent-dock-toggle")));
  });
});

it("accepts an unsent script draft from rest without replacing an existing draft", async () => {
  mockFetch({"GET /api/agent/conversations":()=>json({conversations:[]})});
  renderLayer();
  expect(screen.getByTestId("agent-dock-toggle")).toBeTruthy();
  act(() => openCanvasChat("main", "draft"));
  expect(() => openCanvasChat("main", "other")).toThrow(/unsent/);
  expect((await screen.findByTestId("agent-composer") as HTMLTextAreaElement).value).toBe("draft");
});
