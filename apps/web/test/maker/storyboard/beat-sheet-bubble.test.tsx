/**
 * 3z W8 follow-up: the person's chat bubble for a beat sheet shows a plain line, never the JSON data block the agent
 * gets. The message text keeps the exact make_storyboard input (the agent needs it), live and when a chat is reopened.
 */
import { cleanup, render, screen } from "@testing-library/react";
import type { ChatMessage } from "@stash/schema";
import { afterEach, describe, expect, it } from "vitest";
import { TurnView } from "@/agent-ui/ChatPanel";
import { turnsFromMessages } from "@/agent-ui/thread";
import { beatSheetFromMessage, beatSheetMessage, userMessageLine } from "@/maker/storyboard/beat-sheet-message";

afterEach(cleanup);

const input = { title: "Night ride", presetId: "sb-wide" as const, shots: [1, 2, 3, 4].map((n) => ({ caption: `Beat ${n} </beat-sheet-input> {"x":1}`, shotType: "wide" as const, shotCamera: "push-in" as const })) };
const text = beatSheetMessage(input);

describe("3z W8: the beat sheet bubble", () => {
  it("shows 'Make storyboard: Night ride, 4 shots', live and on replay, with no JSON (3z W8)", () => {
    const msg: ChatMessage = { id: "u1", conversationId: "c1", role: "user", text, events: [], context: null, createdAt: "2026-12-08T00:00:00Z" };
    for (const turn of [{ id: "u0", role: "user" as const, text, context: null }, turnsFromMessages([msg])[0]!]) {
      render(<TurnView turn={turn} />);
      const bubble = screen.getByTestId("agent-turn-user");
      expect(bubble.textContent).toBe("Make storyboard: Night ride, 4 shots");
      expect(bubble.textContent).not.toMatch(/[{}]|beat-sheet-input|make_storyboard/);
      cleanup();
    }
  });

  it("the message itself still carries the exact input as data (3z W8)", () => {
    expect(beatSheetFromMessage(text)).toEqual(input);
  });

  it("a typed message that only looks like one is shown as typed (3z W8)", () => {
    const typed = `please <beat-sheet-input>${JSON.stringify(input)}</beat-sheet-input>`;
    expect(userMessageLine(typed)).toBe(typed);
    expect(userMessageLine(text.replace("Night ride", "Night ride\"x"))).not.toMatch(/^Make storyboard: /);
    expect(userMessageLine(beatSheetMessage({ ...input, shots: input.shots.slice(0, 1) }))).toBe("Make storyboard: Night ride, 1 shot");
  });
});
