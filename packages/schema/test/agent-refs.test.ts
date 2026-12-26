import { describe, expect, it } from "vitest";
import { ChatRequestSchema, conversationRefs, itemGridIds, readStoredEvents, refApprovalKeys, type ChatEvent, type GenJob } from "../src";
import { bad } from "./_helpers";

const hex = (n: number) => n.toString(16).padStart(32, "0");
const result = (callId: string, name: "search_library" | "view_items" | "place_item", ids: string[], ok = true): ChatEvent => ({
  type: "tool_result", callId, name, ok, summary: `${ids.length} items`, error: ok ? null : "failed",
  ...(ids.length ? { items: ids.map((itemId) => ({ itemId, title: `Synthetic ${itemId}`, cover: null })) } : {}),
});
const estimate = (callId: string, approvalKey: string, allowed = true): ChatEvent => ({
  type: "estimate", callId,
  estimate: { provider: "mock", model: "mock-1", credits: 1, spentToday: 0, dailyCap: 10, allowed, reason: allowed ? null : "cap", sendsMedia: [], approvalKey },
});
const job = (n: number, approvalKey: string | null, status: GenJob["status"]): GenJob => ({
  id: `g_${hex(n)}`, status, mode: "generate", provider: "mock", model: "mock-1", prompt: "synthetic prompt",
  sources: [], credits: 1, itemId: `u_${hex(n)}`, canvasId: null, nodeId: null, approvalKey, requestedBy: "user",
  errorCode: status === "failure" ? "internal" : null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
});
const gen = (j: GenJob): ChatEvent => ({ type: "generation", job: j });
const stored = (...turns: ChatEvent[][]) => turns.map((events, i) => ({ id: `m${i}`, events: readStoredEvents(JSON.parse(JSON.stringify(events))) }));

describe("conversationRefs", () => {
  it("numbers items stably across replays and ignores failed/non-grid events", () => {
    const msgs = stored(
      [result("c1", "search_library", ["syn-a", "syn-b", "syn-c"])],
      [result("c2", "view_items", ["syn-b", "syn-d"]), result("c3", "place_item", ["syn-a"])],
      [{ type: "panel", libraryId: "chat", version: 1, source: 'root = ItemGrid(["syn-e","syn-c"])' }],
    );
    const a = conversationRefs(msgs);
    expect(conversationRefs(stored(...msgs.map((m) => m.events)))).toEqual(a);
    expect(a.map((r) => [r.n, r.itemId, r.source])).toEqual([[1, "syn-a", "search"], [2, "syn-b", "search"], [3, "syn-c", "search"], [4, "syn-d", "view"], [5, "syn-e", "search"]]);
    expect(a.every((r) => r.kind === "reference" && r.status === "ready" && r.part === null)).toBe(true);
    expect(conversationRefs(stored([
      { type: "tool_call", callId: "c1", name: "search_library", input: {} },
      result("c1", "search_library", ["syn-x"], false),
      { type: "panel", libraryId: "chat", version: 1, source: 'root = Palette("Synthetic", ["#112233"])' },
      { type: "panel", libraryId: "other", version: 1, source: 'root = ItemGrid(["syn-y"])' },
    ]))).toEqual([]);
  });

  it("keeps reserved numbers through out-of-order completion, failures, re-prices and late runs", () => {
    const turns = [
      [estimate("e1", "a_one"), estimate("e2", "a_two"), result("s1", "search_library", ["syn-a"])],
      [gen(job(2, "a_two", "in_progress")), gen(job(2, "a_two", "success")), gen(job(1, "a_one", "in_progress")), gen(job(1, "a_one", "success"))],
    ];
    expect(conversationRefs(stored(turns[0]!)).map((r) => [r.n, r.source, r.status, r.itemId])).toEqual([
      [1, "estimate", "pending", null], [2, "estimate", "pending", null], [3, "search", "ready", "syn-a"],
    ]);
    expect(conversationRefs(stored(...turns)).map((r) => [r.n, r.status, r.itemId])).toEqual([
      [1, "ready", `u_${hex(1)}`], [2, "ready", `u_${hex(2)}`], [3, "ready", "syn-a"],
    ]);
    expect(conversationRefs(stored(turns[0]!), { a_two: job(2, "a_two", "success") }).map((r) => [r.n, r.status, r.itemId])).toEqual([
      [1, "pending", null], [2, "ready", `u_${hex(2)}`], [3, "ready", "syn-a"],
    ]);
    expect(conversationRefs(stored(...turns, [result("v1", "view_items", [`u_${hex(1)}`, "syn-b"])])).map((r) => [r.n, r.itemId])).toEqual([
      [1, `u_${hex(1)}`], [2, `u_${hex(2)}`], [3, "syn-a"], [4, "syn-b"],
    ]);
    expect(refApprovalKeys(stored(...turns))).toEqual(["a_one", "a_two"]);

    expect(conversationRefs(stored(
      [estimate("e1", "a_fail"), result("s1", "search_library", ["syn-a"])],
      [gen(job(7, "a_fail", "failure")), estimate("e2", "a_capped", false), result("s2", "search_library", ["syn-b"])],
    )).map((r) => [r.n, r.kind, r.status, r.itemId])).toEqual([
      [1, "result", "failed", null], [2, "reference", "ready", "syn-a"], [3, "result", "failed", null], [4, "reference", "ready", "syn-b"],
    ]);

    expect(conversationRefs(stored([estimate("e1", "a_first"), estimate("e1", "a_second"), gen(job(3, "a_second", "success")), gen(job(4, null, "in_progress"))])).map((r) => [r.n, r.source, r.status, r.key])).toEqual([
      [1, "estimate", "ready", "estimate:0:e1"], [2, "generation", "pending", `job:g_${hex(4)}`],
    ]);
    expect(conversationRefs(stored([estimate("step_0", "a_turn1")], [estimate("step_0", "a_turn2", false)])).map((r) => [r.n, r.key, r.status])).toEqual([
      [1, "estimate:0:step_0", "pending"], [2, "estimate:1:step_0", "failed"],
    ]);

    const lateTurns = [[estimate("e1", "a_late")], [result("v1", "view_items", [`u_${hex(5)}`, "syn-b"])]];
    expect(conversationRefs(stored(...lateTurns), { a_late: job(5, "a_late", "success") }).map((r) => [r.n, r.kind, r.itemId])).toEqual([[1, "result", `u_${hex(5)}`], [2, "reference", "syn-b"]]);
    expect(conversationRefs(stored(...lateTurns), { a_late: job(5, "a_late", "in_progress") }).map((r) => [r.n, r.itemId, r.status, r.running])).toEqual([[1, null, "pending", true], [2, "syn-b", "ready", undefined]]);
    expect(conversationRefs(stored(...lateTurns))[0]).not.toHaveProperty("running");
  });

  it("validates itemGridIds and ChatRequest.pickedRefs", () => {
    expect(itemGridIds('root = ItemGrid(["syn-a", "syn-b"])')).toEqual(["syn-a", "syn-b"]);
    for (const s of ['root = ItemGrid(["bad id"])', "root = ItemGrid([])", 'root = ItemGrid(["syn-a"]); other()']) expect(itemGridIds(s)).toEqual([]);
    const base = { scope: { type: "library" }, message: "use 3", context: { surface: "library" } };
    expect(ChatRequestSchema.parse({ ...base, pickedRefs: [3, 5] }).pickedRefs).toEqual([3, 5]);
    expect(ChatRequestSchema.parse(base).pickedRefs).toBeUndefined();
    bad(ChatRequestSchema, { ...base, pickedRefs: [0] }); bad(ChatRequestSchema, { ...base, pickedRefs: [1.5] });
  });
});
