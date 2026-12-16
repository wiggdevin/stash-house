/** Conversation reference numbers (agent-refs.ts). Synthetic ids and titles only. */
import { describe, expect, it } from "vitest";
import { ChatRequestSchema, conversationRefs, itemGridIds, readStoredEvents, refApprovalKeys, type ChatEvent, type GenJob } from "../src";

const hex = (n: number) => n.toString(16).padStart(32, "0");
const card = (itemId: string) => ({ itemId, title: `Synthetic ${itemId}`, cover: null });
const result = (callId: string, name: "search_library" | "view_items" | "place_item", ids: string[], ok = true): ChatEvent => ({
  type: "tool_result",
  callId,
  name,
  ok,
  summary: `${ids.length} items`,
  error: ok ? null : "failed",
  ...(ids.length ? { items: ids.map(card) } : {}),
});
const estimate = (callId: string, approvalKey: string, allowed = true): ChatEvent => ({
  type: "estimate",
  callId,
  estimate: { provider: "mock", model: "mock-1", credits: 1, spentToday: 0, dailyCap: 10, allowed, reason: allowed ? null : "cap", sendsMedia: [], approvalKey },
});
const job = (n: number, approvalKey: string | null, status: GenJob["status"]): GenJob => ({
  id: `g_${hex(n)}`,
  status,
  mode: "generate",
  provider: "mock",
  model: "mock-1",
  prompt: "synthetic prompt",
  sources: [],
  credits: 1,
  itemId: `u_${hex(n)}`,
  canvasId: null,
  nodeId: null,
  approvalKey,
  requestedBy: "user",
  errorCode: status === "failure" ? "internal" : null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});
const gen = (j: GenJob): ChatEvent => ({ type: "generation", job: j });
/** Round-trip through the stored-event reader, as the server and the UI read them. */
const stored = (...turns: ChatEvent[][]) => turns.map((events, i) => ({ id: `m${i}`, events: readStoredEvents(JSON.parse(JSON.stringify(events))) }));

describe("conversationRefs", () => {
  it("(1) replaying the same events twice gives the same numbers; items keep their first number", () => {
    const msgs = stored(
      [result("c1", "search_library", ["syn-a", "syn-b", "syn-c"])],
      [result("c2", "view_items", ["syn-b", "syn-d"]), result("c3", "place_item", ["syn-a"])],
      [{ type: "panel", libraryId: "chat", version: 1, source: 'root = ItemGrid(["syn-e","syn-c"])' }],
    );
    const a = conversationRefs(msgs);
    const b = conversationRefs(stored(...msgs.map((m) => m.events)));
    expect(b).toEqual(a);
    expect(a.map((r) => [r.n, r.itemId, r.source])).toEqual([
      [1, "syn-a", "search"],
      [2, "syn-b", "search"],
      [3, "syn-c", "search"],
      [4, "syn-d", "view"],
      [5, "syn-e", "search"],
    ]);
    expect(a.every((r) => r.kind === "reference" && r.status === "ready" && r.part === null)).toBe(true);
  });

  it("a failed tool result, other panels and tool calls create no numbers", () => {
    const refs = conversationRefs(
      stored([
        { type: "tool_call", callId: "c1", name: "search_library", input: {} },
        result("c1", "search_library", ["syn-x"], false),
        { type: "panel", libraryId: "chat", version: 1, source: 'root = Palette("Synthetic", ["#112233"])' },
        { type: "panel", libraryId: "other", version: 1, source: 'root = ItemGrid(["syn-y"])' },
      ]),
    );
    expect(refs).toEqual([]);
  });

  it("(2) out-of-order job completion keeps the numbers the estimates reserved", () => {
    const k1 = "a_one",
      k2 = "a_two";
    const turns = [
      [estimate("e1", k1), estimate("e2", k2), result("s1", "search_library", ["syn-a"])],
      // The second job finishes first, then the first.
      [gen(job(2, k2, "in_progress")), gen(job(2, k2, "success")), gen(job(1, k1, "in_progress")), gen(job(1, k1, "success"))],
    ];
    const pending = conversationRefs(stored(turns[0]!));
    expect(pending.map((r) => [r.n, r.source, r.status, r.itemId])).toEqual([
      [1, "estimate", "pending", null],
      [2, "estimate", "pending", null],
      [3, "search", "ready", "syn-a"],
    ]);
    const done = conversationRefs(stored(...turns));
    expect(done.map((r) => [r.n, r.status, r.itemId])).toEqual([
      [1, "ready", `u_${hex(1)}`],
      [2, "ready", `u_${hex(2)}`],
      [3, "ready", "syn-a"],
    ]);
    // A job that finished after its run ended is only in the job store: the number does not move either.
    const late = conversationRefs(stored(turns[0]!), { [k2]: job(2, k2, "success") });
    expect(late.map((r) => [r.n, r.status, r.itemId])).toEqual([
      [1, "pending", null],
      [2, "ready", `u_${hex(2)}`],
      [3, "ready", "syn-a"],
    ]);
    // The generated item, shown later in a card, keeps its estimate's number.
    const shownLater = conversationRefs(stored(...turns, [result("v1", "view_items", [`u_${hex(1)}`, "syn-b"])]));
    expect(shownLater.map((r) => [r.n, r.itemId])).toEqual([
      [1, `u_${hex(1)}`],
      [2, `u_${hex(2)}`],
      [3, "syn-a"],
      [4, "syn-b"],
    ]);
    expect(refApprovalKeys(stored(...turns))).toEqual([k1, k2]);
  });

  it("(3) a failed estimate keeps its number with itemId null; numbers are never reused", () => {
    const refs = conversationRefs(
      stored(
        [estimate("e1", "a_fail"), result("s1", "search_library", ["syn-a"])],
        [gen(job(7, "a_fail", "failure")), estimate("e2", "a_capped", false), result("s2", "search_library", ["syn-b"])],
      ),
    );
    expect(refs.map((r) => [r.n, r.kind, r.status, r.itemId])).toEqual([
      [1, "result", "failed", null],
      [2, "reference", "ready", "syn-a"],
      [3, "result", "failed", null],
      [4, "reference", "ready", "syn-b"],
    ]);
  });

  it("re-priced estimates of one call share a number; a job with no estimate gets its own", () => {
    const refs = conversationRefs(
      stored([estimate("e1", "a_first"), estimate("e1", "a_second"), gen(job(3, "a_second", "success")), gen(job(4, null, "in_progress"))]),
    );
    expect(refs.map((r) => [r.n, r.source, r.status, r.key])).toEqual([
      [1, "estimate", "ready", "estimate:0:e1"],
      [2, "generation", "pending", `job:g_${hex(4)}`],
    ]);
  });
});

describe("conversationRefs edge cases", () => {
  it("the same call id in two turns (agy numbers its steps per run) gives two numbers", () => {
    const refs = conversationRefs(stored([estimate("step_0", "a_turn1")], [estimate("step_0", "a_turn2", false)]));
    expect(refs.map((r) => [r.n, r.key, r.status])).toEqual([
      [1, "estimate:0:step_0", "pending"],
      [2, "estimate:1:step_0", "failed"],
    ]);
  });

  it("B3: Run after the turn, then a look at the result: one number for the image, later numbers unchanged", () => {
    // The owner's normal flow: the estimate card shows, the turn ends, Run is clicked (the job is only in the job
    // store, no generation event), then the agent views the result next to another item.
    const turns = [[estimate("e1", "a_late")], [result("v1", "view_items", [`u_${hex(5)}`, "syn-b"])]];
    const refs = conversationRefs(stored(...turns), { a_late: job(5, "a_late", "success") });
    expect(refs.map((r) => [r.n, r.kind, r.itemId])).toEqual([
      [1, "result", `u_${hex(5)}`],
      [2, "reference", "syn-b"],
    ]);
    // A pending job already owns its pre-allocated item id: the card still reuses the number.
    expect(conversationRefs(stored(...turns), { a_late: job(5, "a_late", "in_progress") }).map((r) => [r.n, r.itemId, r.status])).toEqual([
      [1, null, "pending"],
      [2, "syn-b", "ready"],
    ]);
  });
});

describe("itemGridIds and pickedRefs", () => {
  it("reads only a strict ItemGrid call", () => {
    expect(itemGridIds('root = ItemGrid(["syn-a", "syn-b"])')).toEqual(["syn-a", "syn-b"]);
    expect(itemGridIds('root = ItemGrid(["bad id"])')).toEqual([]);
    expect(itemGridIds("root = ItemGrid([])")).toEqual([]);
    expect(itemGridIds('root = ItemGrid(["syn-a"]); other()')).toEqual([]);
  });

  it("ChatRequest carries optional pickedRefs of positive integers", () => {
    const base = { scope: { type: "library" }, message: "use 3", context: { surface: "library" } };
    expect(ChatRequestSchema.parse({ ...base, pickedRefs: [3, 5] }).pickedRefs).toEqual([3, 5]);
    expect(ChatRequestSchema.safeParse({ ...base, pickedRefs: [0] }).success).toBe(false);
    expect(ChatRequestSchema.safeParse({ ...base, pickedRefs: [1.5] }).success).toBe(false);
    expect(ChatRequestSchema.parse(base).pickedRefs).toBeUndefined();
  });
});
