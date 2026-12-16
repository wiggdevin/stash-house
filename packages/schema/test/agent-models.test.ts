import { describe, expect, it } from "vitest";
import {
  AGENT_DEFAULT_MODEL,
  AGENT_MODEL_REGISTRY,
  AGENT_TOOL_INPUTS,
  AgentContextSchema,
  AgentModelsResponseSchema,
  ChatEventSchema,
  ChatRequestSchema,
  readStoredEvents, ConversationResponseSchema,
  GenerateRequestSchema,
  agentModelFor,
} from "../src/index";

const req = { scope: { type: "library" }, message: "hi", context: { surface: "library" } };

describe("model registry", () => {
  it("lists Claude Opus (default), Claude Sonnet, GPT-6.3 Astra and Gemini 4 Neon, and nothing else", () => {
    expect(AGENT_MODEL_REGISTRY.map((m) => [m.id, m.provider, m.runner])).toEqual([
      ["claude-opus-5-5", "claude", "claude-cli"],
      ["claude-sonnet-5-5", "claude", "claude-cli"],
      ["gpt-6.3-astra", "gpt", "codex-cli"],
      ["gemini-4-neon-high", "gemini", "agy-cli"],
    ]);
    expect(AGENT_DEFAULT_MODEL).toBe("claude-opus-5-5");
  });

  it("accepts registry ids and the older default/light choices, and refuses anything else", () => {
    expect(agentModelFor(ChatRequestSchema.parse({ ...req, model: "gpt-6.3-astra" }).model)).toBe("gpt-6.3-astra");
    expect(agentModelFor(ChatRequestSchema.parse({ ...req, model: "light" }).model)).toBe("claude-sonnet-5-5");
    expect(agentModelFor(ChatRequestSchema.parse(req).model)).toBe("claude-opus-5-5");
    for (const model of ["grok-5", "deepseek-flash", "gpt-6-terra", ""]) expect(ChatRequestSchema.safeParse({ ...req, model }).success).toBe(false);
  });

  it("parses the models response with availability and a reason", () => {
    const r = AgentModelsResponseSchema.parse({
      models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra", provider: "gpt", runner: "codex-cli", vision: true, default: false, available: false, reason: "Codex is not signed in" }],
    });
    expect(r.models[0]!.available).toBe(false);
  });
});

describe("inspiration and references", () => {
  it("carries the provider and the inspiration on the start event", () => {
    const e = ChatEventSchema.parse({
      type: "start",
      conversationId: "c",
      runId: "r",
      model: "gemini-4-neon-high",
      provider: "gemini",
      inspiration: { source: "board", count: 40, total: 48, boardId: "b1", boardTitle: "Typography" },
    });
    expect(e).toMatchObject({ provider: "gemini", inspiration: { source: "board", total: 48 } });
    // Older stored runs have neither.
    expect(ChatEventSchema.safeParse({ type: "start", conversationId: "c", runId: "r", model: "claude-opus-5-5" }).success).toBe(true);
  });

  it("takes a boardId in the library context", () => {
    expect(AgentContextSchema.parse({ surface: "library", boardId: "b1" }).boardId).toBe("b1");
  });

  it("generate takes 0 to 4 reference sources; remix still needs 1 to 4", () => {
    const src = (n: number) => Array.from({ length: n }, (_, i) => ({ itemId: `i${i}` }));
    const approved = { provider: "mock" as const, model: "m", resolution: null, quality: null, aspect: "1:1", sourceCount: 0, credits: 1 };
    const gen = (n: number) => GenerateRequestSchema.safeParse({ mode: "generate", prompt: "p", maxCredits: 1, approved, sources: src(n) }).success;
    const remix = (n: number) => GenerateRequestSchema.safeParse({ mode: "remix", prompt: "p", maxCredits: 1, approved, sources: src(n) }).success;
    expect([gen(0), gen(4), gen(5)]).toEqual([true, true, false]);
    expect([remix(0), remix(1), remix(4), remix(5)]).toEqual([false, true, true, false]);
    expect(AGENT_TOOL_INPUTS.generate_image.safeParse({ prompt: "p", maxCredits: 1, sources: src(5) }).success).toBe(false);
  });

  it("view_items takes 1 to 6 items; get_board pages up to 50", () => {
    expect(AGENT_TOOL_INPUTS.view_items.safeParse({ items: [] }).success).toBe(false);
    expect(AGENT_TOOL_INPUTS.view_items.safeParse({ items: [{ itemId: "a", part: "assets[1]" }] }).success).toBe(true);
    expect(AGENT_TOOL_INPUTS.view_items.safeParse({ items: Array.from({ length: 7 }, () => ({ itemId: "a" })) }).success).toBe(false);
    expect(AGENT_TOOL_INPUTS.get_board.safeParse({ boardId: "b1", limit: 51 }).success).toBe(false);
  });
});

it("reads a stored Sol row as Astra but rejects Sol for new messages", () => {
  const id = "c_" + "0".repeat(32);
  const event = { type: "start", model: "gpt-6.2-sol", conversationId: id, runId: "r", provider: "gpt" };
  const row = { id: "m", conversationId: id, role: "assistant", text: "Done", events: [event], context: null, createdAt: "now" };
  const conversation = { id, scope: "library", title: "Test", createdAt: "now", updatedAt: "now" };
  const restored = ConversationResponseSchema.parse({ conversation, messages: [row] });
  expect(restored.messages[0]?.events).toEqual([{ ...event, model: "gpt-6.3-astra" }]);
  expect(readStoredEvents(row.events)).toEqual(restored.messages[0]?.events);
  expect(ChatRequestSchema.safeParse({ ...req, model: event.model }).success).toBe(false);
});
