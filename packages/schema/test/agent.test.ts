import { describe, expect, it } from "vitest";
import {
  AGENT_MESSAGE_MAX,
  AGENT_TOOL_INPUTS,
  AGENT_TOOL_NAMES,
  AgentContextSchema,
  CanvasItemNodeSchema,
  ChatEventSchema,
  ChatRequestSchema,
  FavoriteResponseSchema,
  GenEstimateRequestSchema,
  GenerateRequestSchema,
  GenJobSchema,
  ListItemsQuerySchema,
  StashItemSchema,
  agentModelFor,
  agentToolFullName,
  generatedRights,
  parseScopeKey,
  scopeKey,
  unreviewedRights,
  WORLD_LIMIT,
} from "../src/index";
import { FIXTURES } from "../src/fixtures";

const ctx = { surface: "canvas" as const, selectedNodeIds: ["n1"], itemIds: ["it1"] };

describe("chat request", () => {
  it("parses a canvas message and fills context defaults", () => {
    const r = ChatRequestSchema.parse({ scope: { type: "canvas", canvasId: "main" }, message: " remix this ", context: { surface: "library" } });
    expect(r.message).toBe("remix this");
    expect(r.context.selectedNodeIds).toEqual([]);
    expect(r.context.itemIds).toEqual([]);
  });

  it.each([{ x: 1.5 }, { y: 1.5 }, { x: -1 }, { y: -1 }])("rejects invalid point pixels %o", patch => {
    const mark = { frameId: "n1", width: 1080, height: 1080, x: 0, y: 0 };
    const request = { scope: { type: "canvas", canvasId: "main" }, message: "Here", context: ctx, mark };
    expect(ChatRequestSchema.safeParse(request).success).toBe(true);
    expect(ChatRequestSchema.safeParse({ ...request, mark: { ...mark, ...patch } }).success).toBe(false);
  });

  it("rejects empty or long messages, bad scopes, unknown keys", () => {
    const ok = { scope: { type: "library" }, message: "hi", context: ctx };
    expect(ChatRequestSchema.safeParse(ok).success).toBe(true);
    expect(ChatRequestSchema.safeParse({ ...ok, message: "  " }).success).toBe(false);
    expect(ChatRequestSchema.safeParse({ ...ok, message: "x".repeat(5000) }).success).toBe(true);
    expect(ChatRequestSchema.safeParse({ ...ok, message: "x".repeat(AGENT_MESSAGE_MAX + 1) }).success).toBe(false);
    expect(ChatRequestSchema.safeParse({ ...ok, scope: { type: "canvas", canvasId: "../x" } }).success).toBe(false);
    expect(ChatRequestSchema.safeParse({ ...ok, apiKey: "x" }).success).toBe(false);
    expect(ChatRequestSchema.safeParse({ ...ok, conversationId: "c_nothex" }).success).toBe(false);
    expect(AgentContextSchema.safeParse({ ...ctx, shell: "ls" }).success).toBe(false);
  });

  it("maps model choices and scope keys", () => {
    expect(agentModelFor(undefined)).toBe("claude-opus-5-5");
    expect(agentModelFor("light")).toBe("claude-sonnet-5-5");
    expect(scopeKey({ type: "canvas", canvasId: "main" })).toBe("canvas:main");
    expect(parseScopeKey("canvas:main")).toEqual({ type: "canvas", canvasId: "main" });
    expect(parseScopeKey("library")).toEqual({ type: "library" });
    expect(parseScopeKey("canvas:a/b")).toBeNull();
  });
});

describe("tools", () => {
  it("names every required tool", () => {
    for (const n of [
      "search_library", "get_item", "list_boards", "get_canvas", "get_selection", "place_item", "move_nodes", "resize_node",
      "explode_node", "create_section", "remove_nodes", "generate_image", "remix_image",
    ]) expect(AGENT_TOOL_NAMES).toContain(n);
    expect(agentToolFullName("get_item")).toBe("mcp__stash__get_item");
  });

  it("validates inputs strictly", () => {
    expect(AGENT_TOOL_INPUTS.remix_image.safeParse({ prompt: "warmer", sources: [] }).success).toBe(false);
    expect(AGENT_TOOL_INPUTS.remix_image.safeParse({ prompt: "warmer", sources: [{ itemId: "a" }] }).success).toBe(true);
    expect(AGENT_TOOL_INPUTS.remove_nodes.safeParse({ nodeIds: [] }).success).toBe(false);
    expect(AGENT_TOOL_INPUTS.get_item.safeParse({ itemId: "a", path: "/etc/passwd" }).success).toBe(false);
  });

  it("search_library similarTo takes only limit with it, and names the field it refuses (Spec 3B2b)", () => {
    const s = AGENT_TOOL_INPUTS.search_library;
    expect(s.safeParse({ similarTo: "lib-1" }).success).toBe(true);
    expect(s.safeParse({ similarTo: "lib-1", limit: 10 }).success).toBe(true);
    expect(s.safeParse({ similarTo: "lib-1", limit: 51 }).success).toBe(false);
    expect(s.safeParse({ similarTo: "" }).success).toBe(false);
    const extra = { q: "red", kind: "image", board: "b1", favorite: true, cursor: "20" } as const;
    for (const [key, value] of Object.entries(extra)) {
      const r = s.safeParse({ similarTo: "lib-1", [key]: value });
      expect(r.success).toBe(false);
      expect(r.error?.issues.map((i) => i.message)).toEqual([`similarTo combines only with limit; remove ${key}`]);
    }
    // Presence counts, not truthiness: an empty query or favorite: false is still a second filter.
    expect(s.safeParse({ similarTo: "lib-1", q: "" }).success).toBe(false);
    expect(s.safeParse({ similarTo: "lib-1", favorite: false }).success).toBe(false);
    // The keys stay listable for the connect guide's "Accepted keys" line.
    expect(Object.keys(s.shape)).toContain("similarTo");
  });
});

describe("chat events", () => {
  it("parses each event type", () => {
    const events = [
      { type: "start", conversationId: "c_1", runId: "r1", model: "claude-opus-5-5" },
      { type: "tools", tools: ["mcp__stash__get_item"] },
      { type: "text_delta", text: "Hel" },
      { type: "text", text: "Hello" },
      { type: "tool_call", callId: "t1", name: "place_item", input: { itemId: "a" } },
      { type: "tool_result", callId: "t1", name: "place_item", ok: true, summary: "placed 1 node", error: null },
      { type: "done", conversationId: "c_1", answer: "Done." },
      { type: "error", message: "Timed out", code: "timeout" },
    ];
    for (const e of events) expect(ChatEventSchema.safeParse(e).success, e.type).toBe(true);
    expect(ChatEventSchema.safeParse({ type: "tool_call", callId: "t", name: "Bash", input: {} }).success).toBe(false);
  });
});

describe("generation", () => {
  it("ties sources to the mode", () => {
    expect(GenEstimateRequestSchema.safeParse({ mode: "generate", prompt: "a fox" }).success).toBe(true);
    expect(GenEstimateRequestSchema.safeParse({ mode: "remix", prompt: "a fox" }).success).toBe(false);
    // generate takes up to 4 reference sources (2026-12-08); five is still refused.
    expect(GenEstimateRequestSchema.safeParse({ mode: "generate", prompt: "a fox", sources: [{ itemId: "x" }] }).success).toBe(true);
    expect(GenEstimateRequestSchema.safeParse({ mode: "generate", prompt: "a fox", sources: Array.from({ length: 5 }, () => ({ itemId: "x" })) }).success).toBe(false);
    // A Run carries the approved tuple (Sol review WARN 1); without it the request is refused.
    const approved = { provider: "mock" as const, model: "m", resolution: null, quality: null, aspect: "1:1", sourceCount: 0, credits: 1 };
    expect(GenerateRequestSchema.safeParse({ mode: "remix", prompt: "warmer", sources: [{ itemId: "x" }], maxCredits: 2, approved }).success).toBe(true);
    expect(GenerateRequestSchema.safeParse({ mode: "remix", prompt: "warmer", sources: [{ itemId: "x" }], maxCredits: 2 }).success).toBe(false);
    expect(GenerateRequestSchema.safeParse({ mode: "remix", prompt: "warmer", sources: [{ itemId: "x" }], approved }).success).toBe(false);
    expect(GenerateRequestSchema.safeParse({ mode: "generate", prompt: "x", maxCredits: 1, width: 10 }).success).toBe(false);
  });

  it("parses a job", () => {
    const job = {
      id: `g_${"a".repeat(32)}`, status: "initiated", mode: "generate", provider: "mock", model: "mock", prompt: "a fox",
      sources: [], credits: 1, itemId: `u_${"b".repeat(32)}`, canvasId: "main", nodeId: "n1", requestedBy: "agent:chat",
      errorCode: null, createdAt: "2026-12-07T00:00:00Z", updatedAt: "2026-12-07T00:00:00Z",
    };
    expect(GenJobSchema.safeParse(job).success).toBe(true);
    expect(GenJobSchema.safeParse({ ...job, status: "done" }).success).toBe(false);
  });

  it("makes owned rights that follow the sources for commercial use", () => {
    const text = generatedRights({ setAt: "2026-12-07", provider: "mock", model: "m", sources: [] });
    expect(text.use).toBe("owned");
    expect(text.basis).toBe("user-generated");
    expect(text.commercialUse).toBe(true);
    const remix = generatedRights({ setAt: "2026-12-07", provider: "mock", model: "m", sources: [unreviewedRights("2026-12-07")] });
    expect(remix.commercialUse).toBe(false);
    expect(remix.note).toMatch(/reference-only/);
  });

  it("keeps old items and nodes parsing, and accepts the new optional fields", () => {
    for (const item of Object.values(FIXTURES)) expect(StashItemSchema.safeParse(item).success).toBe(true);
    const img = FIXTURES.image;
    const generated = { ...img, provenance: { ...img.provenance, origin: "user", generation: { jobId: "g_1", mode: "remix", provider: "mock", model: "m", prompt: "p", sourceItemIds: ["a"] } } };
    expect(StashItemSchema.safeParse(generated).success).toBe(true);
    const node = {
      id: "n1", type: "item", name: "x", orderIndex: "a0", parentId: null, left: 0, top: 0, width: 10, height: 10, scaleX: 1, scaleY: 1,
      angle: 0, visible: true, locked: false, itemId: "u_1", itemKind: "image", part: null, display: "card",
      cache: { title: "x", cover: null, width: 10, height: 10 },
    };
    expect(CanvasItemNodeSchema.safeParse(node).success).toBe(true);
    expect(CanvasItemNodeSchema.safeParse({ ...node, createdBy: "agent:chat", genJobId: "g_1", genStatus: "in_progress", genError: null }).success).toBe(true);
    expect(CanvasItemNodeSchema.safeParse({ ...node, genStatus: "nope" }).success).toBe(false);
  });
});

describe("favourites", () => {
  it("adds favorite=1 to the item list query and parses responses", () => {
    expect(ListItemsQuerySchema.parse({ favorite: "1", kind: "image", board: "motion" }).favorite).toBe("1");
    expect(ListItemsQuerySchema.safeParse({ favorite: "yes" }).success).toBe(false);
    expect(FavoriteResponseSchema.parse({ itemId: "a", favorite: true }).favorite).toBe(true);
  });
});

describe("tool_result result cards (slice 1Y)", () => {
  const base = { type: "tool_result", callId: "toolu_1", name: "search_library", ok: true, summary: "2 of 2 items", error: null } as const;
  const card = { itemId: "lib_1", title: "Blue hour", cover: { root: "library", path: "a/b.jpg" } };

  it("parses old stored events without items, and items with or without nodeIds", () => {
    expect(ChatEventSchema.safeParse(base).success).toBe(true);
    const parsed = ChatEventSchema.parse({ ...base, items: [card, { itemId: "u_2", title: "", cover: null, nodeIds: ["n1"] }] });
    expect(parsed.type === "tool_result" && parsed.items?.length).toBe(2);
  });

  it("rejects over-limit and unknown-key items", () => {
    const bad = (items: unknown) => ChatEventSchema.safeParse({ ...base, items }).success;
    expect(bad(Array.from({ length: 24 }, (_, i) => ({ ...card, itemId: `i${i}` })))).toBe(true);
    expect(bad(Array.from({ length: 25 }, (_, i) => ({ ...card, itemId: `i${i}` })))).toBe(false);
    expect(bad([{ ...card, title: "x".repeat(201) }])).toBe(false);
    expect(bad([{ ...card, nodeIds: Array.from({ length: 9 }, (_, i) => `n${i}`) }])).toBe(false);
    expect(bad([{ ...card, href: "https://evil.example" }])).toBe(false);
    expect(bad([{ ...card, cover: { root: "library", path: "a.jpg", extra: 1 } }])).toBe(true); // MediaRef is the shared schema
    expect(bad([{ ...card, cover: "https://evil.example/x.png" }])).toBe(false);
    expect(bad([{ ...card, itemId: "" }])).toBe(false);
    expect(bad([{ title: "no id", cover: null }])).toBe(false);
  });
});

describe("agent context: visible band (slice 2X, request 2G a)", () => {
  it("carries the world rectangle clear of the dock, and refuses an empty or unknown one", () => {
    const base = { surface: "canvas" as const };
    expect(AgentContextSchema.parse({ ...base, visible: { x: -100, y: 20, width: 800, height: 600 } }).visible).toEqual({ x: -100, y: 20, width: 800, height: 600 });
    expect(AgentContextSchema.safeParse({ ...base, visible: null }).success).toBe(true);
    expect(AgentContextSchema.safeParse({ ...base, visible: { x: 0, y: 0, width: 0, height: 10 } }).success).toBe(false);
    expect(AgentContextSchema.safeParse({ ...base, visible: { x: 0, y: 0, width: 10, height: 10, zoom: 1 } }).success).toBe(false);
  });

  it("keeps the band and its far edges inside WORLD_LIMIT (review 2z W8)", () => {
    const base = { surface: "canvas" as const };
    const ok = (visible: object) => AgentContextSchema.safeParse({ ...base, visible }).success;
    expect(ok({ x: -WORLD_LIMIT, y: -WORLD_LIMIT, width: WORLD_LIMIT, height: WORLD_LIMIT })).toBe(true);
    expect(ok({ x: WORLD_LIMIT - 10, y: 0, width: 10, height: 10 })).toBe(true);
    expect(ok({ x: -WORLD_LIMIT - 1, y: 0, width: 10, height: 10 })).toBe(false);
    expect(ok({ x: 0, y: WORLD_LIMIT + 1, width: 10, height: 10 })).toBe(false);
    expect(ok({ x: 0, y: 0, width: WORLD_LIMIT + 1, height: 10 })).toBe(false);
    expect(ok({ x: 0, y: 0, width: 10, height: 1e300 })).toBe(false);
    expect(ok({ x: WORLD_LIMIT - 10, y: 0, width: 11, height: 10 })).toBe(false);
    expect(ok({ x: 0, y: WORLD_LIMIT - 10, width: 10, height: 11 })).toBe(false);
  });
});
