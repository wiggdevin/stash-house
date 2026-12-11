import { ChatEventSchema, type ChatEvent } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { applyEvent, finishTurn, newAssistantTurn, turnsFromMessages } from "@/agent-ui/thread";
import { CONV, fixture } from "./helpers";

const events = (): ChatEvent[] =>
  fixture("chat-run.ndjson")
    .trim()
    .split("\n")
    .flatMap((l) => {
      try {
        const r = ChatEventSchema.safeParse(JSON.parse(l));
        return r.success ? [r.data] : [];
      } catch {
        return [];
      }
    });

describe("thread reducer", () => {
  it("folds a recorded run into text blocks, one line per tool call, an estimate and one generation card", () => {
    const t = events().reduce(applyEvent, newAssistantTurn("a"));
    expect(t.status).toBe("done");
    expect(t.model).toBe("claude-opus-5-5");
    expect(t.parts.map((p) => p.kind)).toEqual(["text", "tool", "tool", "estimate", "tool", "generation", "text"]);
    const tools = t.parts.filter((p) => p.kind === "tool");
    expect(tools.map((p) => [p.name, p.status, p.summary])).toEqual([
      ["get_selection", "ok", "2 nodes, 2 items"],
      ["search_library", "ok", "12 results"],
      ["remix_image", "ok", "job started, placeholder placed"],
    ]);
    const gen = t.parts.find((p) => p.kind === "generation");
    expect(gen?.kind === "generation" && gen.job.status).toBe("success");
    // `text` replaced its deltas and `done` did not repeat the answer.
    const texts = t.parts.filter((p) => p.kind === "text").map((p) => p.text);
    expect(texts).toEqual(["Looking at your selection.", "Done: I remixed **Blue hour** at dusk."]);
  });

  it("adds done.answer only when no text streamed, and marks a run that ends without done", () => {
    const a = applyEvent(newAssistantTurn("a"), { type: "done", conversationId: CONV, answer: "Only answer" });
    expect(a.parts).toEqual([{ kind: "text", text: "Only answer", open: false }]);
    const b = finishTurn(applyEvent(newAssistantTurn("b"), { type: "text_delta", text: "half" }), "ended");
    expect(b.status).toBe("error");
    expect(b.error).toBe("The reply was interrupted.");
    expect(b.parts).toEqual([{ kind: "text", text: "half", open: false }]);
    expect(finishTurn(newAssistantTurn("empty"), "ended").error).toBe("The agent stopped without an answer.");
    const c = applyEvent(newAssistantTurn("c"), { type: "error", message: "", code: "stopped" });
    expect(c.status).toBe("stopped");
  });

  it("rebuilds stored messages without showing tool inputs", () => {
    const turns = turnsFromMessages([
      { id: "m1", conversationId: CONV, role: "user", text: "hi", events: [], context: null, createdAt: "x" },
      {
        id: "m2",
        conversationId: CONV,
        role: "assistant",
        text: "Hello",
        events: [{ type: "tool_call", callId: "k", name: "list_boards", input: { a: 1 } }],
        context: null,
        createdAt: "x",
      },
    ]);
    expect(turns[0]).toMatchObject({ role: "user", text: "hi" });
    expect(turns[1]).toMatchObject({ role: "assistant", status: "done" });
    expect(turns[1]!.role === "assistant" && turns[1]!.parts.map((p) => p.kind)).toEqual(["tool", "text"]);
  });
});

describe("result cards on tool parts (slice 1Y)", () => {
  const items = [
    { itemId: "a", title: "Blue hour", cover: { root: "library" as const, path: "p/a.jpg" } },
    { itemId: "b", title: "Red", cover: null, nodeIds: ["n1"] },
  ];
  const call: ChatEvent = { type: "tool_call", callId: "k", name: "search_library", input: { q: "blue" } };
  const result: ChatEvent = { type: "tool_result", callId: "k", name: "search_library", ok: true, summary: "2 of 2 items", error: null, items };

  it("keeps items on the tool part for a live run", () => {
    const t = [call, result].reduce(applyEvent, newAssistantTurn("a"));
    const tool = t.parts.find((p) => p.kind === "tool");
    expect(tool).toMatchObject({ kind: "tool", status: "ok", items });
    // An old event without items gives a tool part without items.
    const old = applyEvent(applyEvent(newAssistantTurn("b"), call), { ...result, items: undefined } as ChatEvent);
    expect(old.parts[0]!.kind === "tool" && old.parts[0]!.items).toBeUndefined();
  });

  it("rebuilds the same cards from a stored conversation", () => {
    const [, turn] = turnsFromMessages([
      { id: "m1", conversationId: CONV, role: "user", text: "find blue", events: [], context: null, createdAt: "x" },
      { id: "m2", conversationId: CONV, role: "assistant", text: "Found two.", events: [call, result], context: null, createdAt: "x" },
    ]);
    const tool = turn!.role === "assistant" ? turn!.parts.find((p) => p.kind === "tool") : null;
    expect(tool).toMatchObject({ kind: "tool", items });
  });
});
