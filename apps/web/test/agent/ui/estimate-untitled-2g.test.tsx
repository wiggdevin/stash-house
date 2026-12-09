/** The estimate card names what it sends by title, never by item id (slice 2G; wave-1 review WARN 7). */
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { renderLayer } from "./layer";
import { controlledBody, fixture, json, mockFetch, ndjson } from "./helpers";

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("estimate card (slice 2G)", () => {
  it("says 'an untitled item' for media with no title, not its id", async () => {
    const body = controlledBody();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    const box = screen.getByTestId("agent-composer");
    fireEvent.change(box, { target: { value: "Remix it" } });
    fireEvent.keyDown(box, { key: "Enter" });
    const lines = fixture("chat-run.ndjson")
      .trim()
      .split("\n")
      .map((l) => l.replace('"title":"Blue hour","rightsUse"', '"title":"  ","rightsUse"'));
    await act(async () => {
      for (const l of lines) body.push(l);
      body.close();
    });
    await waitFor(() => expect(screen.getByTestId("agent-estimate-card")).toBeTruthy());
    const card = screen.getByTestId("agent-estimate-card").textContent ?? "";
    expect(card).toContain("Sends an untitled item");
    expect(card).not.toContain("img_1");
  });
});
