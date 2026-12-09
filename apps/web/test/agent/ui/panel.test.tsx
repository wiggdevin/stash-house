/** Wave 0 (roadmap 2026-12-08): a `panel` event becomes a thread part and renders the genui stub slot. */
import { cleanup, render, screen } from "@testing-library/react";
import type { ChatEvent, ChatMessage } from "@stash/schema";
import { afterEach, describe, expect, it } from "vitest";
import { Part } from "@/agent-ui/ChatPanel";
import { applyEvent, newAssistantTurn, turnsFromMessages } from "@/agent-ui/thread";

afterEach(cleanup);

const panel: ChatEvent = { type: "panel", libraryId: "chat", version: 1, source: 'root = Note("<img src=x onerror=alert(1)>")' };

describe("panel events in the chat", () => {
  it("adds a panel part live and on replay", () => {
    let t = newAssistantTurn("a1");
    t = applyEvent(t, { type: "text_delta", text: "Here is a palette." });
    t = applyEvent(t, panel);
    expect(t.parts).toEqual([
      { kind: "text", text: "Here is a palette.", open: false },
      { kind: "panel", libraryId: "chat", version: 1, source: panel.type === "panel" ? panel.source : "" },
    ]);
    const msg: ChatMessage = { id: "m1", conversationId: "c1", role: "assistant", text: "", events: [panel], context: null, createdAt: "2026-12-08T00:00:00Z" };
    const [turn] = turnsFromMessages([msg]);
    expect(turn?.role === "assistant" && turn.parts.map((p) => p.kind)).toEqual(["panel"]);
  });

  it("renders one muted line from the stub, never the source as HTML", () => {
    const { container } = render(<Part part={{ kind: "panel", libraryId: "chat", version: 1, source: panel.type === "panel" ? panel.source : "" }} live={false} />);
    const block = screen.getByTestId("agent-generated-block");
    expect(block.dataset.library).toBe("chat");
    expect(block.className).toContain("text-muted-foreground");
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).not.toContain("onerror");
  });
});
