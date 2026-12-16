/**
 * Audit wave 3 (agent-ui): a turn that ends in an error closes its open tool calls, live and after reload, and a
 * cut-off turn does not list reads (chat history, app guide, friction report) as saved work.
 */
import { cleanup, render, screen } from "@testing-library/react";
import type { ChatEvent, ChatMessage } from "@stash/schema";
import { afterEach, describe, expect, it } from "vitest";
import { TurnView } from "@/agent-ui/ChatPanel";
import { applyEvent, newAssistantTurn, savedSteps, turnsFromMessages, type AssistantTurn } from "@/agent-ui/thread";

afterEach(cleanup);

const CONV = "c_" + "1".repeat(32);
const STOP = "Stopped: the run reached its time limit. The work it saved so far is kept.";
const open: ChatEvent[] = [
  { type: "start", conversationId: CONV, runId: "r_" + "1".repeat(32), model: "claude-opus-5-5", provider: "claude" },
  { type: "tool_call", callId: "t1", name: "remix_image", input: {} },
];
const stored = (events: ChatEvent[]): ChatMessage => ({
  id: "m_" + "2".repeat(32), conversationId: CONV, role: "assistant", text: "", events, context: null, createdAt: "2026-12-15T08:00:00.000Z",
});
const tool = (t: AssistantTurn) => t.parts.find((p) => p.kind === "tool");

describe("an error closes open tool calls (astra/neon-agent-ui-*-r1-2/3)", () => {
  for (const end of [
    { type: "error", code: "timeout", reason: "ceiling", message: STOP },
    { type: "error", code: "stopped", message: "Stopped." },
    { type: "error", code: "agent_error", message: "The agent failed." },
  ] as ChatEvent[]) {
    it(`marks the cut-off call failed, not running (${"code" in end ? end.code : ""})`, () => {
      const live = [...open, end].reduce(applyEvent, newAssistantTurn("a"));
      expect(tool(live)).toMatchObject({ status: "error", error: null });
      const [replayed] = turnsFromMessages([stored([...open, end])]) as [AssistantTurn];
      expect(tool(replayed)).toMatchObject({ status: "error", error: null });
      expect(savedSteps(live)).toEqual([]);
    });
  }

  it("renders no Running line once the turn has failed", () => {
    const live = [...open, { type: "error", code: "timeout", reason: "ceiling", message: STOP } as ChatEvent].reduce(applyEvent, newAssistantTurn("a"));
    const { container } = render(<TurnView turn={live} />);
    expect(container.querySelector('[data-status="running"]')).toBeNull();
    expect(screen.queryByText(/Running:/)).toBeNull();
  });
});

describe("a cut-off note leaves out reads (opus/astra/neon-agent-ui-*-r1-2/3/4)", () => {
  // The report_friction case is synthetic: the runner suppresses its events, so the UI does not see it today.
  for (const name of ["get_canvas_history", "get_app_guide", "report_friction"] as const) {
    it(`does not list ${name} as saved work`, () => {
      const t = [
        open[0]!,
        { type: "tool_call", callId: "r1", name, input: {} },
        { type: "tool_result", callId: "r1", name, ok: true, summary: "read 3 entries", error: null },
        { type: "error", code: "timeout", reason: "ceiling", message: STOP },
      ].reduce((turn, e) => applyEvent(turn, e as ChatEvent), newAssistantTurn("a"));
      expect(t.cutOff).toBe(true);
      expect(savedSteps(t)).toEqual([]);
    });
  }
});
