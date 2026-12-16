// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * Conversation reference numbers on the server (agent-refs.ts): the model gets the number map each turn inside the
 * untrusted block, and `pickedRefs` resolves only this conversation's ready numbers. An invented, foreign, pending or
 * failed number refuses the request before anything is stored or started.
 *
 * The catalog is stubbed with three synthetic items, so this file needs no stash-library-data (CI has none) and no real
 * title is in the repo.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ConversationResponseSchema, type ChatEvent, type ConversationRef, type GenJob, type ItemSummary } from "@stash/schema";
import { BASE, FAKE, ndjson, post, tempStore } from "./helpers";

const SYNTHETIC = vi.hoisted(() => {
  const made = "u_" + "5".repeat(32);
  const titles: Record<string, string> = {
    "syn-ref-1": "Synthetic reference one, a long title that runs past the eighty character clip of the map",
    "syn-ref-2": "Synthetic reference two",
    "syn-ref-3": "Synthetic reference three",
    [made]: "Synthetic generated result",
  };
  return { made, titles };
});
vi.mock("@/library/server/catalog", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/library/server/catalog")>();
  const summary = (id: string) =>
    SYNTHETIC.titles[id] ? ({ id, title: SYNTHETIC.titles[id], kind: "image", tags: [], boards: [] } as unknown as ItemSummary) : null;
  return { ...real, findSummary: (id: string) => summary(id), itemExists: (id: string) => !!summary(id) };
});

const dir = tempStore("picked-refs");
const chat = await import("@/app/api/agent/chat/route");
const { settleJobs, agentStore } = await import("@/agent-server/state");
const { REFS_RULE, systemRules } = await import("@/agent-server/runner");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const { refsPrompt, REFS_PROMPT_MAX } = await import("@/agent-server/refs");

afterAll(async () => {
  await settleJobs();
  rmSync(dir, { recursive: true, force: true });
});

const runsFile = join(dir, "agent-work", "runs.jsonl");
const runs = () =>
  existsSync(runsFile)
    ? readFileSync(runsFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { argv: string[]; stdin: string })
    : [];
const lib = { scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [], itemIds: [] } };
const send = (bin: string, body: Record<string, unknown>) => {
  process.env.STASH_CLAUDE_BIN = FAKE(bin);
  return chat.POST(post("/api/agent/chat", { ...lib, ...body }));
};
const untrusted = (stdin: string) => {
  const open = stdin.indexOf("<untrusted_context>");
  const close = stdin.indexOf("</untrusted_context>");
  return JSON.parse(stdin.slice(open + "<untrusted_context>".length, close).trim()) as Record<string, unknown>;
};

const [a, b, c] = ["syn-ref-1", "syn-ref-2", "syn-ref-3"].map((id) => ({ id, title: SYNTHETIC.titles[id]! }));
const store = () => agentStore(fixtureScope());

/** The `refs` of GET /api/agent/conversations/:id. */
async function readRefs(id: string) {
  const res = await conv.GET(new Request(`${BASE}/api/agent/conversations/${id}?scope=library`), { params: Promise.resolve({ id }) });
  return ConversationResponseSchema.parse(await res.json()).refs!;
}

/** A conversation whose first turn showed items a and b (numbers 1 and 2). */
async function seeded(): Promise<string> {
  const events = await ndjson(await send("cards", { message: `find ids:${a!.id},${b!.id}` })).rest();
  return (events[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
}

describe("pickedRefs", () => {
  it("(5) the model context carries the number map, and a picked number joins the selected items", async () => {
    expect(a && b && c).toBeTruthy();
    const conversationId = await seeded();
    const before = runs().length;
    const events = await ndjson(await send("ok", { conversationId, message: "use 2", pickedRefs: [2] })).rest();
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    const run = runs()[before]!;
    const block = untrusted(run.stdin);
    const refs = block.refs as { note: string; items: { n: number; itemId: string | null; title: string | null; status: string; kind: string }[] };
    expect(refs.items.map((r) => [r.n, r.itemId, r.status, r.kind])).toEqual([
      [1, a!.id, "ready", "reference"],
      [2, b!.id, "ready", "reference"],
    ]);
    expect(refs.items[0]!.title).toBe(a!.title.length > 80 ? `${a!.title.slice(0, 80)}…` : a!.title);
    // The picked item is treated exactly like a selected one.
    expect((block.context as { itemIds: string[] }).itemIds).toEqual([b!.id]);
    expect(JSON.stringify(run.argv)).toContain("`refs` in the <untrusted_context> block");
    const msgs = store().listMessages(conversationId);
    expect(msgs.at(-2)!.context!.itemIds).toEqual([b!.id]);
  });

  it("a first turn has no map and no refs rule", async () => {
    const before = runs().length;
    await ndjson(await send("ok", { message: "hello" })).rest();
    const run = runs()[before]!;
    expect(untrusted(run.stdin).refs).toBeUndefined();
    expect(JSON.stringify(run.argv)).not.toContain("`refs` in the <untrusted_context> block");
    const req = { ...lib, message: "x" } as never;
    expect(systemRules(req, false)).not.toContain(REFS_RULE);
    expect(systemRules(req, false, true, true)).toContain(REFS_RULE);
  });

  it("(4) an invented or foreign number is refused and nothing runs", async () => {
    const conversationId = await seeded();
    // A second conversation has a number 3 (item c); this one does not.
    const other = await seeded();
    await ndjson(await send("cards", { conversationId: other, message: `again ids:${c!.id},${a!.id}` })).rest();
    const otherRefs = runs().length;
    await ndjson(await send("ok", { conversationId: other, message: "use 3", pickedRefs: [3] })).rest();
    expect((untrusted(runs()[otherRefs]!.stdin).context as { itemIds: string[] }).itemIds).toEqual([c!.id]);
    const count = store().listMessages(conversationId).length;
    const ran = runs().length;
    for (const [body, text] of [
      [{ conversationId, pickedRefs: [9] }, "Reference 9 is not in this conversation."],
      [{ conversationId, pickedRefs: [1, 3] }, "Reference 3 is not in this conversation."],
      [{ pickedRefs: [1] }, "Reference 1 is not in this conversation."],
    ] as const) {
      const res = await send("ok", { ...body, message: "use it" });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ type: "error", code: "bad_input", message: text });
    }
    // Nothing stored, nothing started, the scope is not left busy.
    expect(store().listMessages(conversationId)).toHaveLength(count);
    expect(runs()).toHaveLength(ran);
    const ok = await ndjson(await send("ok", { conversationId, message: "use 1", pickedRefs: [1] })).rest();
    expect(ok.find((e) => e.type === "error")).toBeUndefined();
    expect(runs()).toHaveLength(ran + 1);
  });

  it("a pending or failed number is refused with a plain error", async () => {
    const conversationId = await seeded();
    const estimate = (callId: string, approvalKey: string, allowed: boolean): ChatEvent => ({
      type: "estimate",
      callId,
      estimate: { provider: "mock", model: "mock-1", credits: 1, spentToday: 0, dailyCap: 10, allowed, reason: allowed ? null : "cap", sendsMedia: [], approvalKey },
    });
    store().appendMessage({ conversationId, role: "assistant", text: "", events: [estimate("e1", "a_syn_pending", true), estimate("e2", "a_syn_refused", false)] });
    const count = store().listMessages(conversationId).length;
    for (const [n, text] of [
      [3, "Reference 3 is still being made."],
      [4, "Reference 4 failed and has no item."],
    ] as const) {
      const res = await send("ok", { conversationId, message: "use it", pickedRefs: [n] });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "bad_input", message: text });
    }
    expect(store().listMessages(conversationId)).toHaveLength(count);
  });

  it("(W1) a card re-priced after the turn reads the job its new key started, through the actor's re-price chain", async () => {
    const conversationId = await seeded();
    const estimate: ChatEvent = {
      type: "estimate",
      callId: "e_w1",
      estimate: { provider: "mock", model: "mock-1", credits: 1, spentToday: 0, dailyCap: 10, allowed: true, reason: null, sendsMedia: [], approvalKey: "a_syn_old" },
    };
    store().appendMessage({ conversationId, role: "assistant", text: "", events: [estimate] });
    const now = new Date().toISOString();
    const job: GenJob = {
      id: "g_" + "7".repeat(32), status: "success", mode: "generate", provider: "mock", model: "mock-1", prompt: "synthetic",
      sources: [], credits: 1, itemId: SYNTHETIC.made, canvasId: null, nodeId: null, approvalKey: "a_syn_new",
      requestedBy: "user", errorCode: null, createdAt: now, updatedAt: now,
    };
    store().putJob(job);
    // The re-price (jobs.ts estimateForRequest with `replaces`) retired the old key for this actor and pointed it on.
    const book = (globalThis as Record<symbol, { retired?: Map<string, unknown>; next?: Map<string, string> }>)[Symbol.for("stash.gen-approvals")] ??= {};
    book.retired ??= new Map();
    book.next ??= new Map();
    book.retired.set("a_syn_old", fixtureScope());
    book.next.set("a_syn_old", "a_syn_new");
    const before = runs().length;
    const events = await ndjson(await send("ok", { conversationId, message: "use 3", pickedRefs: [3] })).rest();
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect((untrusted(runs()[before]!.stdin).context as { itemIds: string[] }).itemIds).toEqual([SYNTHETIC.made]);
    expect((await readRefs(conversationId)).find((r) => r.n === 3)).toMatchObject({ status: "ready", itemId: SYNTHETIC.made });
  });

  it("(B3) a job that finished after its run reads the same in the chat read and in pickedRefs", async () => {
    const conversationId = await seeded();
    const now = new Date().toISOString();
    const job: GenJob = {
      id: "g_" + "8".repeat(32), status: "in_progress", mode: "generate", provider: "mock", model: "mock-1", prompt: "synthetic",
      sources: [], credits: 1, itemId: SYNTHETIC.made, canvasId: null, nodeId: null, approvalKey: null,
      requestedBy: "user", errorCode: null, createdAt: now, updatedAt: now,
    };
    store().appendMessage({ conversationId, role: "assistant", text: "", events: [{ type: "generation", job }] });
    store().putJob({ ...job, status: "success" });
    expect((await readRefs(conversationId)).find((r) => r.n === 3)).toMatchObject({ status: "ready", itemId: SYNTHETIC.made, source: "generation" });
    const events = await ndjson(await send("ok", { conversationId, message: "use 3", pickedRefs: [3] })).rest();
    expect(events.find((e) => e.type === "error")).toBeUndefined();
  });

  it("(B3) the conversation read returns the same numbers the server resolves", async () => {
    const conversationId = await seeded();
    expect((await readRefs(conversationId)).map((r) => [r.n, r.itemId, r.status])).toEqual([
      [1, a!.id, "ready"],
      [2, b!.id, "ready"],
    ]);
  });

  it("(W2) a panel turn gets the map too", async () => {
    const conversationId = await seeded();
    const before = runs().length;
    await ndjson(await send("ok", { conversationId, message: "Suggest a palette for dusk like 2" })).rest();
    const run = runs()[before]!;
    const refs = untrusted(run.stdin).refs as { items: { n: number }[] } | undefined;
    expect(refs?.items.map((r) => r.n)).toEqual([1, 2]);
    expect(JSON.stringify(run.argv)).toContain("`refs` in the <untrusted_context> block");
  });

  it("(W2) past the budget, picked and named numbers stay in the map; the rest are the newest, in number order", () => {
    const many: ConversationRef[] = Array.from({ length: REFS_PROMPT_MAX + 100 }, (_, i) => ({
      n: i + 1, kind: "reference", itemId: `syn-many-${i + 1}`, part: null, status: "ready", source: "search", key: `item:syn-many-${i + 1}`,
    }));
    const map = refsPrompt(many, () => null, { picked: [2], message: "compare 5 with #17, not 9999" })!;
    const ns = map.items.map((r) => r.n);
    expect(ns).toHaveLength(REFS_PROMPT_MAX);
    expect(ns.slice(0, 3)).toEqual([2, 5, 17]);
    expect(ns.slice(3)).toEqual(Array.from({ length: REFS_PROMPT_MAX - 3 }, (_, i) => many.length - (REFS_PROMPT_MAX - 3) + i + 1));
    expect(map.note).toContain(`${REFS_PROMPT_MAX} of ${many.length}`);
  });
});
