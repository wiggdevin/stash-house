/**
 * E2: after a run cut off by a time limit, the chat says what was saved (finished tool calls that change something, in
 * plain words) and offers Continue, which sends the next turn in the same conversation. Live and from history.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ChatEvent, ChatMessage } from "@stash/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { continueOffered, TurnView } from "@/agent-ui/ChatPanel";
import { applyEvent, CONTINUE_MESSAGE, newAssistantTurn, savedSteps, turnsFromMessages, type AssistantTurn } from "@/agent-ui/thread";

afterEach(cleanup);

const STOP = "Stopped: nothing came from the agent for 300 s. The work it saved so far is kept.";
const run: ChatEvent[] = [
  { type: "start", conversationId: "c_" + "1".repeat(32), runId: "r_" + "1".repeat(32), model: "claude-opus-5-5", provider: "claude" },
  { type: "tool_call", callId: "t1", name: "search_library", input: {} },
  { type: "tool_result", callId: "t1", name: "search_library", ok: true, summary: "3 of 3 items", error: null },
  { type: "tool_call", callId: "t2", name: "generate_image", input: {} },
  { type: "tool_result", callId: "t2", name: "generate_image", ok: true, summary: "job succeeded", error: null },
  { type: "tool_call", callId: "t3", name: "remix_image", input: {} },
  { type: "text_delta", text: "Made the first poster" },
  { type: "error", code: "timeout", reason: "idle", message: STOP },
];
const cutOff = (events = run): AssistantTurn => events.reduce(applyEvent, newAssistantTurn("a"));

describe("a cut-off turn (E2)", () => {
  it("lists only the finished calls that changed something, in the tool line's words", () => {
    const t = cutOff();
    expect(t.cutOff).toBe(true);
    expect(savedSteps(t)).toEqual(["Generate image: job succeeded"]);
  });

  it("leaves out calls whose result says nothing changed, and tools this release does not know", () => {
    const noChange: ChatEvent[] = [
      { type: "tool_call", callId: "n1", name: "remove_nodes", input: {} },
      { type: "tool_result", callId: "n1", name: "remove_nodes", ok: true, summary: "removed 0, refused 2", error: null },
      { type: "tool_call", callId: "n2", name: "update_card", input: {} },
      { type: "tool_result", callId: "n2", name: "update_card", ok: true, summary: "card unchanged", error: null },
      { type: "tool_call", callId: "n3", name: "remove_card_row", input: {} },
      { type: "tool_result", callId: "n3", name: "remove_card_row", ok: true, summary: "row already gone", error: null },
      { type: "tool_other", phase: "result", callId: "n4", name: "future_tool", ok: true, summary: "done" } as ChatEvent,
    ];
    expect(savedSteps(cutOff([...run.slice(0, -1), ...noChange, run.at(-1)!]))).toEqual(["Generate image: job succeeded"]);
  });

  it("offers Continue only on the last turn, while nothing runs, waits or is stale", () => {
    const t = cutOff();
    const idle = { turns: [t], busy: false, stale: false, op: null, thread: "ready" } as unknown as Parameters<typeof continueOffered>[0];
    expect(continueOffered(idle, t)).toBe(true);
    expect(continueOffered({ ...idle, busy: true }, t)).toBe(false);
    expect(continueOffered({ ...idle, stale: true }, t)).toBe(false);
    expect(continueOffered({ ...idle, op: { kind: "delete" } } as never, t)).toBe(false);
    expect(continueOffered({ ...idle, thread: "failed" } as never, t)).toBe(false);
    expect(continueOffered({ ...idle, turns: [t, newAssistantTurn("b")] }, t)).toBe(false);
    const done = cutOff(run.slice(0, -1));
    expect(continueOffered({ ...idle, turns: [done] }, done)).toBe(false);
  });

  it("shows the saved work and a Continue button that sends the next turn", () => {
    const onContinue = vi.fn();
    render(<TurnView turn={cutOff()} onContinue={onContinue} />);
    const note = screen.getByTestId("agent-cut-off");
    expect(note.textContent).toContain("Saved before it stopped");
    expect(note.textContent).toContain("Generate image: job succeeded");
    expect(note.textContent).not.toContain("Search library");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(CONTINUE_MESSAGE).toBe("Continue where you stopped.");
    // The stop line and the partial reply stay.
    expect(screen.getByTestId("agent-turn-error").textContent).toBe(STOP);
    expect(screen.getByTestId("agent-turn-assistant").textContent).toContain("Made the first poster");
  });

  it("says when nothing was saved", () => {
    render(<TurnView turn={cutOff(run.filter((e) => !("callId" in e) || e.callId === "t1"))} onContinue={() => {}} />);
    expect(screen.getByTestId("agent-cut-off").textContent).toContain("Nothing was saved before it stopped.");
  });

  it("still says what was saved without Continue, and shows nothing on a turn that failed another way", () => {
    render(<TurnView turn={cutOff()} />);
    expect(screen.getByTestId("agent-cut-off").textContent).toContain("Generate image: job succeeded");
    expect(screen.queryByTestId("agent-continue")).toBeNull();
    cleanup();
    const failed = cutOff([...run.slice(0, -1), { type: "error", code: "agent_error", message: "The agent failed." }]);
    expect(failed.cutOff).toBeUndefined();
    render(<TurnView turn={failed} onContinue={() => {}} />);
    expect(screen.queryByTestId("agent-cut-off")).toBeNull();
  });

  it("is rebuilt from a stored conversation, including one written before the reason field", () => {
    const stored = (events: ChatEvent[]): ChatMessage => ({
      id: "m_" + "2".repeat(32),
      conversationId: "c_" + "1".repeat(32),
      role: "assistant",
      text: "Made the first poster",
      events,
      context: null,
      createdAt: "2026-12-14T08:00:00.000Z",
    });
    const [now] = turnsFromMessages([stored(run)]) as [AssistantTurn];
    expect(now.cutOff).toBe(true);
    expect(savedSteps(now)).toEqual(["Generate image: job succeeded"]);
    const [old] = turnsFromMessages([stored([...run.slice(0, -1), { type: "error", code: "timeout", message: "The agent timed out after 300 s." }])]) as [AssistantTurn];
    expect(old.cutOff).toBe(true);
  });
});
