// @vitest-environment node
import {
  ChatMessageSchema,
  readStoredEvents,
  RESEARCH_TOOL_RESULTS_MAX,
  type ChatEvent,
  type ChatMessage,
  type ResearchResultItem,
} from "@stash/schema";
import { describe, expect, it } from "vitest";
import { parseChatLine } from "@/agent-ui/client";
import { applyEvent, newAssistantTurn, researchPartOf, turnsFromMessages, type AssistantTurn, type TurnPart } from "@/agent-ui/thread";

const CONV = "c_" + "7".repeat(32);

function row(i: number, over: Partial<ResearchResultItem> = {}): ResearchResultItem {
  return {
    id: `rr_${i.toString(16).padStart(16, "0")}`,
    title: `Result ${i}`,
    url: `https://example.com/ref/${i}`,
    source: "web",
    snippet: `Snippet ${i}`,
    imageUrl: `https://images.example.com/${i}.jpg`,
    tags: ["warm"],
    savable: true,
    provenance: { source: "web", query: "warm interiors", pageUrl: null, retrievedAt: "2026-12-19T20:00:00.000Z" },
    ...over,
  };
}

const call = (callId = "call_r1"): ChatEvent => ({ type: "tool_call", callId, name: "research_web", input: { query: "warm interiors" } });

function result(research: unknown, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "tool_result", callId: "call_r1", name: "research_web", ok: true, summary: "found 3 results", error: null, research, ...over };
}

/** Streams events the way the browser does: each NDJSON line is parsed with ChatEventSchema, then reduced. */
function live(lines: unknown[]): AssistantTurn {
  let turn = newAssistantTurn("a_live");
  for (const line of lines) {
    const event = parseChatLine(JSON.stringify(line));
    if (event) turn = applyEvent(turn, event);
  }
  return turn;
}

/** Loads a stored assistant message the way a reopened conversation does. */
function replay(events: unknown[]): AssistantTurn {
  const message: ChatMessage = ChatMessageSchema.parse({
    id: "m_a",
    conversationId: CONV,
    role: "assistant",
    text: "Here are some references.",
    events: readStoredEvents(events),
    context: null,
    createdAt: "2026-12-19T20:00:00.000Z",
  });
  const [turn] = turnsFromMessages([message]);
  return turn as AssistantTurn;
}

const toolPart = (turn: AssistantTurn) => turn.parts.find((p): p is Extract<TurnPart, { kind: "tool" }> => p.kind === "tool")!;

describe("research results on chat turns", () => {
  const good = { results: [row(1), row(2), row(3)], warnings: ["Awwwards did not answer."] };

  it("carries typed results onto a live research_web part", () => {
    const part = toolPart(live([call(), result(good)]));
    expect(part).toMatchObject({ name: "research_web", status: "ok", summary: "found 3 results" });
    expect(part.research).toEqual({ results: [row(1), row(2), row(3)], warnings: ["Awwwards did not answer."] });
  });

  it("gives a replayed conversation the same parts as the live run", () => {
    const events = [call(), result(good)];
    expect(toolPart(replay(events)).research).toEqual(toolPart(live(events)).research);
  });

  it("drops invalid rows one by one and keeps the first row for each URL, live and on replay", () => {
    const messy = {
      results: [
        row(1),
        { ...row(2), url: "not a url" },
        { ...row(3), id: "bad id" },
        { ...row(4), savable: "yes" },
        { ...row(5), extra: "field" },
        "just a string",
        null,
        row(6, { url: row(1).url }),
        row(7),
      ],
      warnings: [],
    };
    for (const turn of [live([call(), result(messy)]), replay([call(), result(messy)])]) {
      const part = toolPart(turn);
      expect(part.status).toBe("ok");
      expect(part.research?.results.map((r) => r.id)).toEqual([row(1).id, row(7).id]);
    }
  });

  it("keeps the event and its summary when the whole payload is malformed, with no research key", () => {
    for (const research of [{ results: "nope" }, { warnings: ["no results key"] }, 42, "text"]) {
      for (const turn of [live([call(), result(research)]), replay([call(), result(research)])]) {
        const part = toolPart(turn);
        expect(part).toMatchObject({ status: "ok", summary: "found 3 results" });
        expect("research" in part).toBe(false);
      }
    }
  });

  it("leaves older summary-only turns exactly as before, with no research key", () => {
    const old = { type: "tool_result", callId: "call_r1", name: "research_web", ok: true, summary: "found 3 results", error: null };
    for (const turn of [live([call(), old]), replay([call(), old])]) {
      const part = toolPart(turn);
      expect(part).toEqual({ kind: "tool", callId: "call_r1", name: "research_web", status: "ok", summary: "found 3 results", error: null });
    }
  });

  it("never attaches research to a failed call or to another tool", () => {
    const failed = result(good, { ok: false, summary: "", error: "search failed" });
    const other = result(good, { name: "search_library" });
    for (const event of [failed, other]) {
      const callEvent = event.name === "search_library" ? { ...call(), name: "search_library" } : call();
      for (const turn of [live([callEvent, event]), replay([callEvent, event])]) expect("research" in toolPart(turn)).toBe(false);
    }
  });

  it("keeps warnings when no row survives, and drops the key when nothing is left at all", () => {
    expect(toolPart(live([call(), result({ results: [{ bad: true }], warnings: ["Inspo catalog is offline."] })])).research).toEqual({
      results: [],
      warnings: ["Inspo catalog is offline."],
    });
    expect("research" in toolPart(live([call(), result({ results: [{ bad: true }] })]))).toBe(false);
    expect("research" in toolPart(live([call(), result({ results: [], warnings: [] })]))).toBe(false);
  });

  it("salvages an over-long payload or bad warnings the same way live and on replay", () => {
    const long = { results: Array.from({ length: RESEARCH_TOOL_RESULTS_MAX + 1 }, (_, i) => row(i)), warnings: "not a list" };
    const [livePart, replayPart] = [live([call(), result(long)]), replay([call(), result(long)])].map(toolPart);
    expect(livePart!.research?.results).toHaveLength(RESEARCH_TOOL_RESULTS_MAX);
    expect(livePart!.research).toEqual(replayPart!.research);
  });

  it("caps rows at the shared maximum when read directly", () => {
    const many = { results: Array.from({ length: RESEARCH_TOOL_RESULTS_MAX + 10 }, (_, i) => row(i)), warnings: [] };
    expect(researchPartOf(many)?.results).toHaveLength(RESEARCH_TOOL_RESULTS_MAX);
    expect(researchPartOf(undefined)).toBeUndefined();
    expect(researchPartOf({ warnings: ["x"] })).toBeUndefined();
  });

  it("keeps research when a done event settles the turn", () => {
    const turn = live([call(), result(good), { type: "done", conversationId: CONV, answer: "Here they are." }]);
    expect(turn.status).toBe("done");
    expect(toolPart(turn).research?.results).toHaveLength(3);
  });
});
