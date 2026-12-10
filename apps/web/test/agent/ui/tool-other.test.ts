/** S4a-1 decision 7: a stored tool of a later release shows as a finished neutral tool line, never running. */
import { readStoredEvents } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { TOOL_LABELS, toolSummaryText, turnsFromMessages } from "@/agent-ui/thread";

const message = (events: unknown[]) => ({ id: "m1", conversationId: "c_" + "a".repeat(32), role: "assistant" as const, text: "Checked.", events: readStoredEvents(events), context: null, createdAt: "2026-12-10T10:00:00.000Z" });

describe("tool_other in the thread", () => {
  it("replays a later release's tool as one finished line with its words, and the answer text after it", () => {
    const [turn] = turnsFromMessages([
      message([
        { type: "tool_call", callId: "k1", name: "check_site_future", input: {} },
        { type: "tool_result", callId: "k1", name: "check_site_future", ok: true, summary: "3 pages fine", error: null },
      ]),
    ]);
    if (turn?.role !== "assistant") throw new Error("expected an assistant turn");
    expect(turn.status).toBe("done");
    expect(turn.parts.map((p) => p.kind)).toEqual(["tool", "text"]);
    const tool = turn.parts[0]!;
    if (tool.kind !== "tool") throw new Error("expected a tool line");
    expect(tool.status).toBe("ok");
    expect(toolSummaryText(tool)).toBe("Used a tool (check_site_future): 3 pages fine");
  });

  it("a failed result is an error line; a call with no result adds nothing", () => {
    const [turn] = turnsFromMessages([
      message([
        { type: "tool_call", callId: "k1", name: "check_site_future", input: {} },
        { type: "tool_result", callId: "k1", name: "check_site_future", ok: false, summary: "", error: "no" },
        { type: "tool_call", callId: "k2", name: "other_future", input: {} },
      ]),
    ]);
    if (turn?.role !== "assistant") throw new Error("expected an assistant turn");
    const tools = turn.parts.filter((p) => p.kind === "tool");
    expect(tools.map((p) => [p.status, p.summary])).toEqual([["error", "Used a tool (check_site_future)"]]);
  });

  it("B2: an unknown name that is an Object.prototype key still gets the neutral string label; the name is in the summary", () => {
    for (const name of ["constructor", "toString", "__proto__", "check_site_future"]) {
      const [turn] = turnsFromMessages([
        message([
          { type: "tool_call", callId: "k1", name, input: {} },
          { type: "tool_result", callId: "k1", name, ok: true, summary: "done", error: null },
        ]),
      ]);
      if (turn?.role !== "assistant") throw new Error("expected an assistant turn");
      const tool = turn.parts[0]!;
      if (tool.kind !== "tool") throw new Error("expected a tool line");
      // What ChatPanel renders as the label (TOOL_LABELS[part.name]).
      expect(TOOL_LABELS[tool.name], name).toBe("Other tool");
      expect(toolSummaryText(tool)).toBe(`Used a tool (${name}): done`);
    }
  });
});
