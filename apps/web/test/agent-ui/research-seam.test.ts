// @vitest-environment node
// #3 and #8 together: a research_web result streamed through the chat reducer reaches the results grid whole, with
// each row's id, provenance and savable as the shared contract gives them, so a save sends the full claim (#7).
import type { ChatEvent, ResearchResultItem } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { parseChatLine } from "@/agent-ui/client";
import { researchOf } from "@/agent-ui/research-results";
import { applyEvent, newAssistantTurn, type TurnPart } from "@/agent-ui/thread";

const row = (i: number, over: Partial<ResearchResultItem> = {}): ResearchResultItem => ({
  id: `rr_${i.toString(16).padStart(16, "0")}`, title: `Result ${i}`, url: `https://example.com/ref/${i}`, source: "web",
  imageUrl: `https://images.example.com/${i}.jpg`, savable: i !== 2,
  provenance: { source: "web", query: "warm interiors", pageUrl: null, retrievedAt: "2026-12-19T20:00:00.000Z", alsoFoundIn: ["inspo"] },
  ...over,
});

function toolPart(research: unknown): Extract<TurnPart, { kind: "tool" }> {
  let turn = newAssistantTurn("a_seam");
  const lines: ChatEvent[] = [
    { type: "tool_call", callId: "call_s", name: "research_web", input: { query: "warm interiors" } } as ChatEvent,
    { type: "tool_result", callId: "call_s", name: "research_web", ok: true, summary: "found", error: null, research } as unknown as ChatEvent,
  ];
  for (const line of lines) { const e = parseChatLine(JSON.stringify(line)); if (e) turn = applyEvent(turn, e); }
  const part = turn.parts.find((p): p is Extract<TurnPart, { kind: "tool" }> => p.kind === "tool");
  if (!part) throw new Error("no tool part");
  return part;
}

describe("research from the reducer to the results grid", () => {
  it("keeps every row's id, provenance and savable, and drops only the thumbnail", () => {
    const rows = [row(1), row(2), row(3)];
    const grid = researchOf(toolPart({ results: rows, warnings: ["21st.dev did not answer"] }));
    expect(grid).toEqual({ results: rows.map(({ imageUrl: _drop, ...r }) => r), warnings: ["21st.dev did not answer"] });
  });
  it("shows no row the grid could not save with a full claim, nor a non-https link", () => {
    const { provenance: _p, ...noProvenance } = row(4);
    const grid = researchOf(toolPart({ results: [row(1), noProvenance, row(5, { url: "http://example.com/plain" })], warnings: [] }));
    expect(grid?.results.map((r) => r.id)).toEqual([row(1).id]);
  });
});
