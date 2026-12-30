import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AGENT_DEFAULT_MODEL, AGENT_MESSAGE_MAX, AGENT_MODEL_REGISTRY, AGENT_TOOL_INPUTS, AGENT_TOOL_NAMES,
  AgentContextSchema, AgentInspirationSchema, AgentModelsResponseSchema, CanvasItemNodeSchema, ChatEventSchema,
  ChatMessageSchema, ChatRequestSchema, ConversationResponseSchema, FavoriteResponseSchema,
  GenEstimateRequestSchema, GenJobSchema, GenerateRequestSchema, ListItemsQuerySchema, StashItemSchema, ViewItemSchema,
  WORLD_LIMIT, agentModelFor, agentToolFullName, generatedRights, parseScopeKey, readStoredEvents, scopeKey, unreviewedRights,
} from "../src/index";
import { FIXTURES } from "../src/fixtures";
import { approved, bad, itemNode, ok } from "./_helpers";

const ctx = { surface: "canvas" as const, selectedNodeIds: ["n1"], itemIds: ["it1"] };
const libReq = { scope: { type: "library" }, message: "hi", context: { surface: "library" } };

describe("chat request, models and scope", () => {
  it("parses canvas messages, defaults, scopes and rejects invalid requests", () => {
    const r = ChatRequestSchema.parse({ scope: { type: "canvas", canvasId: "main" }, message: " remix this ", context: { surface: "library" } });
    expect([r.message, r.context.selectedNodeIds, r.context.itemIds]).toEqual(["remix this", [], []]);
    const base = { scope: { type: "library" }, message: "hi", context: ctx };
    ok(ChatRequestSchema, base);
    ok(ChatRequestSchema, { ...base, message: "x".repeat(5000) });
    for (const patch of [{ message: "  " }, { message: "x".repeat(AGENT_MESSAGE_MAX + 1) }, { scope: { type: "canvas", canvasId: "../x" } }, { apiKey: "x" }, { conversationId: "c_nothex" }])
      bad(ChatRequestSchema, { ...base, ...patch });
    bad(AgentContextSchema, { ...ctx, shell: "ls" });
    expect([agentModelFor(undefined), agentModelFor("light")]).toEqual(["claude-opus-5-6", "claude-sonnet-5-6"]);
    expect(scopeKey({ type: "canvas", canvasId: "main" })).toBe("canvas:main");
    expect([parseScopeKey("canvas:main"), parseScopeKey("library"), parseScopeKey("canvas:a/b")]).toEqual([
      { type: "canvas", canvasId: "main" }, { type: "library" }, null,
    ]);
  });

  it.each([{ x: 1.5 }, { y: 1.5 }, { x: -1 }, { y: -1 }])("rejects invalid point pixels %o", (patch) => {
    const mark = { frameId: "n1", width: 1080, height: 1080, x: 0, y: 0 };
    const req = { scope: { type: "canvas", canvasId: "main" }, message: "Here", context: ctx, mark };
    ok(ChatRequestSchema, req);
    bad(ChatRequestSchema, { ...req, mark: { ...mark, ...patch } });
  });

  it("checks model registry, legacy choices, models response and Sol->Astra read compat", () => {
    expect(AGENT_MODEL_REGISTRY.map((m) => [m.id, m.provider, m.runner])).toEqual([
      ["claude-opus-5-6", "claude", "claude-cli"], ["claude-sonnet-5-6", "claude", "claude-cli"],
      ["gpt-6.3-astra", "gpt", "codex-cli"], ["gemini-4-neon-high", "gemini", "agy-cli"],
    ]);
    expect(AGENT_DEFAULT_MODEL).toBe("claude-opus-5-6");
    expect(agentModelFor(ChatRequestSchema.parse({ ...libReq, model: "gpt-6.3-astra" }).model)).toBe("gpt-6.3-astra");
    expect(agentModelFor(ChatRequestSchema.parse({ ...libReq, model: "light" }).model)).toBe("claude-sonnet-5-6");
    expect(agentModelFor(ChatRequestSchema.parse(libReq).model)).toBe("claude-opus-5-6");
    for (const model of ["grok-5", "deepseek-flash", "gpt-6-terra", "", "gpt-6.2-sol", "claude-opus-5-5", "claude-sonnet-5-5"]) bad(ChatRequestSchema, { ...libReq, model });
    expect(AgentModelsResponseSchema.parse({
      models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra", provider: "gpt", runner: "codex-cli", vision: true, default: false, available: false, reason: "Codex is not signed in" }],
    }).models[0]!.available).toBe(false);

    const id = "c_" + "0".repeat(32);
    const ev = { type: "start", model: "gpt-6.2-sol", conversationId: id, runId: "r", provider: "gpt" };
    const row = { id: "m", conversationId: id, role: "assistant", text: "Done", events: [ev], context: null, createdAt: "now" };
    const restored = ConversationResponseSchema.parse({ conversation: { id, scope: "library", title: "Test", createdAt: "now", updatedAt: "now" }, messages: [row] });
    expect(restored.messages[0]?.events).toEqual([{ ...ev, model: "gpt-6.3-astra" }]);
    expect(readStoredEvents(row.events)).toEqual(restored.messages[0]?.events);
    for (const [was, now] of [["claude-opus-5-5", "claude-opus-5-6"], ["claude-sonnet-5-5", "claude-sonnet-5-6"]])
      expect(readStoredEvents([{ ...ev, model: was, provider: "claude" }])).toEqual([{ ...ev, model: now, provider: "claude" }]);
  });

  it("checks context boardId, picks and visible band bounds", () => {
    expect(AgentContextSchema.parse({ surface: "library", boardId: "b1" }).boardId).toBe("b1");
    expect(AgentContextSchema.parse({ surface: "canvas", picks: [{ itemId: "a", role: "background" }, { itemId: "b", part: "assets[0]", role: "component" }] }).picks).toHaveLength(2);
    bad(AgentContextSchema, { surface: "canvas", picks: [{ itemId: "a", role: "hero" }] });
    expect(AgentContextSchema.parse({ surface: "canvas", visible: { x: -100, y: 20, width: 800, height: 600 } }).visible).toEqual({ x: -100, y: 20, width: 800, height: 600 });
    ok(AgentContextSchema, { surface: "canvas", visible: null });
    for (const v of [
      { x: -WORLD_LIMIT, y: -WORLD_LIMIT, width: WORLD_LIMIT, height: WORLD_LIMIT },
      { x: WORLD_LIMIT - 10, y: 0, width: 10, height: 10 },
    ]) ok(AgentContextSchema, { surface: "canvas", visible: v });
    for (const v of [
      { x: 0, y: 0, width: 0, height: 10 }, { x: 0, y: 0, width: 10, height: 10, zoom: 1 },
      { x: -WORLD_LIMIT - 1, y: 0, width: 10, height: 10 }, { x: 0, y: WORLD_LIMIT + 1, width: 10, height: 10 },
      { x: 0, y: 0, width: WORLD_LIMIT + 1, height: 10 }, { x: 0, y: 0, width: 10, height: 1e300 },
      { x: WORLD_LIMIT - 10, y: 0, width: 11, height: 10 }, { x: 0, y: WORLD_LIMIT - 10, width: 10, height: 11 },
    ]) bad(AgentContextSchema, { surface: "canvas", visible: v });
  });
});

describe("tools, events, stored events and frame scope", () => {
  it("validates tool names, strict inputs, similarTo, view_items and get_board", () => {
    for (const n of ["search_library", "get_item", "list_boards", "get_canvas", "get_selection", "place_item", "move_nodes", "resize_node", "explode_node", "create_section", "remove_nodes", "generate_image", "remix_image"])
      expect(AGENT_TOOL_NAMES).toContain(n);
    expect(agentToolFullName("get_item")).toBe("mcp__stash__get_item");
    bad(AGENT_TOOL_INPUTS.remix_image, { prompt: "warmer", sources: [] });
    ok(AGENT_TOOL_INPUTS.remix_image, { prompt: "warmer", sources: [{ itemId: "a" }] });
    bad(AGENT_TOOL_INPUTS.remove_nodes, { nodeIds: [] });
    bad(AGENT_TOOL_INPUTS.get_item, { itemId: "a", path: "/etc/passwd" });
    const sl = AGENT_TOOL_INPUTS.search_library;
    ok(sl, { similarTo: "lib-1" }); ok(sl, { similarTo: "lib-1", limit: 10 });
    bad(sl, { similarTo: "lib-1", limit: 51 }); bad(sl, { similarTo: "" });
    for (const [k, v] of Object.entries({ q: "red", kind: "image", board: "b1", favorite: true, cursor: "20" })) {
      const r = sl.safeParse({ similarTo: "lib-1", [k]: v });
      expect(r.success).toBe(false);
      expect(r.error?.issues.map((i) => i.message)).toEqual([`similarTo combines only with limit; remove ${k}`]);
    }
    bad(sl, { similarTo: "lib-1", q: "" }); bad(sl, { similarTo: "lib-1", favorite: false });
    expect(Object.keys(sl.shape)).toContain("similarTo");
    bad(AGENT_TOOL_INPUTS.view_items, { items: [] });
    ok(AGENT_TOOL_INPUTS.view_items, { items: [{ itemId: "a", part: "assets[1]" }] });
    bad(AGENT_TOOL_INPUTS.view_items, { items: Array.from({ length: 7 }, () => ({ itemId: "a" })) });
    ok(AGENT_TOOL_INPUTS.view_items, { items: [{ itemId: "a", stops: [3] }, { itemId: "a", part: "assets[1]", stops: [4, 1, 2, 3] }] });
    for (const stops of [[], [0], [-1], [1.5], [201], ["1"], [1, 2, 3, 4, 5], 3]) bad(AGENT_TOOL_INPUTS.view_items, { items: [{ itemId: "a", stops }] });
    bad(AGENT_TOOL_INPUTS.view_items, { items: [{ itemId: "a", stops: [1], motion: { startMs: 0, endMs: 100 } }] });
    bad(ViewItemSchema, { itemId: "a", stops: [1], motion: { startMs: 0, endMs: 100 } });
    ok(ViewItemSchema, { itemId: "a", part: null, stops: [1] }); ok(ViewItemSchema, { itemId: "a", motion: { startMs: 0, endMs: 100 } });
    bad(AGENT_TOOL_INPUTS.get_board, { boardId: "b1", limit: 51 });
  });

  it("parses chat events, result cards and inspiration start events", () => {
    for (const e of [
      { type: "start", conversationId: "c_1", runId: "r1", model: "claude-opus-5-6" },
      { type: "tools", tools: ["mcp__stash__get_item"] }, { type: "text_delta", text: "Hel" }, { type: "text", text: "Hello" },
      { type: "tool_call", callId: "t1", name: "place_item", input: { itemId: "a" } },
      { type: "tool_result", callId: "t1", name: "place_item", ok: true, summary: "placed 1 node", error: null },
      { type: "done", conversationId: "c_1", answer: "Done." }, { type: "error", message: "Timed out", code: "timeout" },
    ]) ok(ChatEventSchema, e, e.type);
    bad(ChatEventSchema, { type: "tool_call", callId: "t", name: "Bash", input: {} });
    expect(ChatEventSchema.parse({
      type: "start", conversationId: "c", runId: "r", model: "gemini-4-neon-high", provider: "gemini",
      inspiration: { source: "board", count: 40, total: 48, boardId: "b1", boardTitle: "Typography" },
    })).toMatchObject({ provider: "gemini", inspiration: { source: "board", total: 48 } });

    const base = { type: "tool_result", callId: "toolu_1", name: "search_library", ok: true, summary: "2 of 2 items", error: null } as const;
    const card = { itemId: "lib_1", title: "Blue hour", cover: { root: "library", path: "a/b.jpg" } };
    ok(ChatEventSchema, base);
    const parsed = ChatEventSchema.parse({ ...base, items: [card, { itemId: "u_2", title: "", cover: null, nodeIds: ["n1"] }] });
    expect(parsed.type === "tool_result" && parsed.items?.length).toBe(2);
    ok(ChatEventSchema, { ...base, items: Array.from({ length: 24 }, (_, i) => ({ ...card, itemId: `i${i}` })) });
    ok(ChatEventSchema, { ...base, items: [{ ...card, cover: { root: "library", path: "a.jpg", extra: 1 } }] });
    for (const items of [
      Array.from({ length: 25 }, (_, i) => ({ ...card, itemId: `i${i}` })),
      [{ ...card, title: "x".repeat(201) }], [{ ...card, nodeIds: Array.from({ length: 9 }, (_, i) => `n${i}`) }],
      [{ ...card, href: "https://evil.example" }], [{ ...card, cover: "https://evil.example/x.png" }],
      [{ ...card, itemId: "" }], [{ title: "no id", cover: null }],
    ]) bad(ChatEventSchema, { ...base, items });
  });

  it("readStoredEvents converts unknown tools to tool_other, truncates, and rejects malformed envelopes", () => {
    const call = (name: string) => ({ type: "tool_call", callId: "t1", name, input: { frameId: "f" } });
    const res = (name: string, over: object = {}) => ({ type: "tool_result", callId: "t1", name, ok: true, summary: "checked 3 pages", error: null, ...over });
    const known = [{ type: "text", text: "Built it." }, call("build_site"), res("build_site", { summary: "site rev 1" })];
    expect(readStoredEvents([known[0], call("check_site_future"), res("check_site_future"), known[1], known[2]])).toEqual([
      known[0], { type: "tool_other", callId: "t1", name: "check_site_future", phase: "call" },
      { type: "tool_other", callId: "t1", name: "check_site_future", phase: "result", ok: true, summary: "checked 3 pages" },
      known[1], known[2],
    ]);
    expect(readStoredEvents([res("x".repeat(80), { ok: false, summary: "s".repeat(300) })])).toEqual([
      { type: "tool_other", callId: "t1", name: "x".repeat(64), phase: "result", ok: false, summary: "s".repeat(200) },
    ]);
    for (const invalid of [
      [{ type: "tool_result", callId: "t1", name: "build_site", ok: "yes" }],
      [{ type: "tool_call", callId: 7, name: "check_site_future" }], [{ type: "tool_call", callId: "t1", name: "" }],
      [{ type: "future_event" }], { not: "an array" },
      [res("check_site_future", { ok: "yes" })], [res("check_site_future", { summary: 7 })], [res("check_site_future", { error: 7 })],
      [{ type: "tool_result", callId: "t1", name: "check_site_future", summary: "x", error: null }],
      [{ type: "tool_result", callId: "t1", name: "check_site_future", ok: true, error: null }],
      [{ type: "tool_call", name: "check_site_future", input: {} }],
      [{ type: "tool_result", callId: "t1", name: "check_site_future", ok: "yes", summary: 7, error: 7 }],
    ]) expect(() => readStoredEvents(invalid)).toThrow();
    expect(readStoredEvents([{ ...call("check_site_future"), input: [1, "two"] }, res("check_site_future", { items: [{ future: true }] })]).map((e) => e.type)).toEqual(["tool_other", "tool_other"]);
    bad(ChatEventSchema, call("check_site_future")); bad(ChatEventSchema, res("check_site_future"));
  });

  it("parses pre-frame-scope fixture and validates frame scope & inside count", () => {
    const fixture = JSON.parse(readFileSync(join(__dirname, "fixtures", "chat-before-frame-scope.json"), "utf8")) as { messages: unknown[]; startEvents: unknown[] };
    for (const m of fixture.messages) {
      const parsed = ChatMessageSchema.parse(m);
      expect(readStoredEvents(parsed.events)).toEqual(parsed.events);
    }
    // Those runs were on a model since retired; everything else about them reads back as written.
    for (const e of fixture.startEvents) expect(ChatEventSchema.parse(e)).toEqual({ ...(e as object), model: "claude-opus-5-6" });
    expect((ChatMessageSchema.parse(fixture.messages[1]).events[0] as { inspiration?: unknown }).inspiration).toEqual({ source: "canvas", count: 35, total: 51 });
    const scope = { frames: [{ id: "f1", name: "Storyboard", makeType: "storyboard", layers: 3 }], frameCount: 1, via: "selected" as const, others: 2 };
    expect(AgentInspirationSchema.parse({ source: "selection", count: 1, total: 1, scope }).scope).toEqual(scope);
    expect(AgentInspirationSchema.parse({ source: "canvas", count: 3, total: 3 })).toEqual({ source: "canvas", count: 3, total: 3 });
    ok(ChatEventSchema, { type: "start", conversationId: "c", runId: "r", model: "claude-opus-5-6", inspiration: { source: "selection", count: 1, total: 1, scope } });
    bad(AgentInspirationSchema, { source: "none", count: 0, total: 0, scope: { ...scope, frames: Array.from({ length: 9 }, (_, i) => ({ id: `f${i}`, name: "F", makeType: "board", layers: 0 })) } });
    bad(AgentInspirationSchema, { source: "none", count: 0, total: 0, scope: { ...scope, frames: [{ ...scope.frames[0], name: "x".repeat(201) }] } });
    const child = { frames: [{ id: "f1", name: "Ad", makeType: "ad", layers: 3 }], frameCount: 1, via: "child" as const, others: 1, inside: 1 };
    expect(AgentInspirationSchema.parse({ source: "selection", count: 1, total: 1, scope: child }).scope).toEqual(child);
    const { inside: _i, ...older } = child;
    expect(AgentInspirationSchema.parse({ source: "selection", count: 1, total: 1, scope: older }).scope).toEqual(older);
  });
});

describe("generation and favourites", () => {
  it("validates sources per mode, approved tuple, jobs, rights, compat and favourites", () => {
    const src = (n: number) => Array.from({ length: n }, (_, i) => ({ itemId: `i${i}` }));
    ok(GenEstimateRequestSchema, { mode: "generate", prompt: "a fox" });
    bad(GenEstimateRequestSchema, { mode: "remix", prompt: "a fox" });
    ok(GenEstimateRequestSchema, { mode: "generate", prompt: "a fox", sources: src(1) });
    bad(GenEstimateRequestSchema, { mode: "generate", prompt: "a fox", sources: src(5) });
    const gen = (n: number) => GenerateRequestSchema.safeParse({ mode: "generate", prompt: "p", maxCredits: 1, approved, sources: src(n) }).success;
    const remix = (n: number) => GenerateRequestSchema.safeParse({ mode: "remix", prompt: "p", maxCredits: 1, approved, sources: src(n) }).success;
    expect([gen(0), gen(4), gen(5), remix(0), remix(1), remix(4), remix(5)]).toEqual([true, true, false, false, true, true, false]);
    bad(GenerateRequestSchema, { mode: "remix", prompt: "warmer", sources: src(1), maxCredits: 2 });
    bad(GenerateRequestSchema, { mode: "remix", prompt: "warmer", sources: src(1), approved });
    bad(GenerateRequestSchema, { mode: "generate", prompt: "x", maxCredits: 1, width: 10 });
    bad(AGENT_TOOL_INPUTS.generate_image, { prompt: "p", maxCredits: 1, sources: src(5) });

    const job = {
      id: `g_${"a".repeat(32)}`, status: "initiated", mode: "generate", provider: "mock", model: "mock", prompt: "a fox",
      sources: [], credits: 1, itemId: `u_${"b".repeat(32)}`, canvasId: "main", nodeId: "n1", requestedBy: "agent:chat",
      errorCode: null, createdAt: "2026-12-07T00:00:00Z", updatedAt: "2026-12-07T00:00:00Z",
    };
    ok(GenJobSchema, job); bad(GenJobSchema, { ...job, status: "done" });

    const textRights = generatedRights({ setAt: "2026-12-07", provider: "mock", model: "m", sources: [] });
    expect([textRights.use, textRights.basis, textRights.commercialUse]).toEqual(["owned", "user-generated", true]);
    const remixRights = generatedRights({ setAt: "2026-12-07", provider: "mock", model: "m", sources: [unreviewedRights("2026-12-07")] });
    expect(remixRights.commercialUse).toBe(false);
    expect(remixRights.note).toMatch(/reference-only/);

    for (const item of Object.values(FIXTURES)) ok(StashItemSchema, item);
    ok(StashItemSchema, { ...FIXTURES.image, provenance: { ...FIXTURES.image.provenance, origin: "user", generation: { jobId: "g_1", mode: "remix", provider: "mock", model: "m", prompt: "p", sourceItemIds: ["a"] } } });
    const node = itemNode();
    ok(CanvasItemNodeSchema, node);
    ok(CanvasItemNodeSchema, { ...node, createdBy: "agent:chat", genJobId: "g_1", genStatus: "in_progress", genError: null });
    bad(CanvasItemNodeSchema, { ...node, genStatus: "nope" });

    expect(ListItemsQuerySchema.parse({ favorite: "1", kind: "image", board: "motion" }).favorite).toBe("1");
    bad(ListItemsQuerySchema, { favorite: "yes" });
    expect(FavoriteResponseSchema.parse({ itemId: "a", favorite: true }).favorite).toBe(true);
  });
});
