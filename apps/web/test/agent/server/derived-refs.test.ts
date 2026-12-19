// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * Fixes made from a chat result card ("Needs a fix" → Estimate → Run) are started by the browser, so no stored event
 * names them. The server numbers a finished fix from its item's generation provenance (refs.ts): after the numbers
 * already given, before later turns, once per image, and never an unrelated job. Synthetic ids and titles only; the
 * catalog is stubbed, so no stash-library-data is needed.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ConversationResponseSchema, type ChatEvent, type GenJob, type ItemSummary, type StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { getStore } from "@stash/data";
import { BASE, FAKE, ndjson, post, tempStore } from "./helpers";

vi.mock("@/library/server/catalog", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/library/server/catalog")>();
  const summary = (id: string) =>
    /^(syn-ref-\d|u_[0-9a-f]{32})$/.test(id) ? ({ id, title: `Synthetic ${id}`, kind: "image", tags: [], boards: [] } as unknown as ItemSummary) : null;
  return { ...real, findSummary: (id: string) => summary(id), itemExists: (id: string) => !!summary(id) };
});

/** Runs before the runner's first await (buildInspiration): a write landing while a turn starts. */
const hooks: { inspiration?: () => void } = {};
vi.mock("@/agent-server/inspiration", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/agent-server/inspiration")>();
  return { ...real, buildInspiration: (...a: Parameters<typeof real.buildInspiration>) => (hooks.inspiration?.(), real.buildInspiration(...a)) };
});

const dir = tempStore("derived-refs");
const chat = await import("@/app/api/agent/chat/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const { settleJobs, agentStore, agentGlobals } = await import("@/agent-server/state");
const { conversationRefMap, refsPrompt, DERIVED_REFS_MAX } = await import("@/agent-server/refs");

afterAll(async () => {
  await settleJobs();
  rmSync(dir, { recursive: true, force: true });
});

const scope = () => fixtureScope();
const runsFile = join(dir, "agent-work", "runs.jsonl");
const runs = () => (existsSync(runsFile) ? readFileSync(runsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { stdin: string }) : []);
const untrusted = (stdin: string) =>
  JSON.parse(stdin.slice(stdin.indexOf("<untrusted_context>") + "<untrusted_context>".length, stdin.indexOf("</untrusted_context>")).trim()) as Record<string, unknown>;
const store = () => agentStore(scope());
const tick = () => new Promise((r) => setTimeout(r, 3));
let seq = 0;
const hex = (n: number) => n.toString(16).padStart(32, "0");

/** A finished job and its item, as jobs.ts stores them on success. */
async function made(o: { mode?: "generate" | "remix"; sources?: string[]; requestedBy?: string; canvasId?: string | null; status?: GenJob["status"]; approvalKey?: string | null; item?: boolean } = {}) {
  await tick();
  const n = ++seq;
  const now = new Date().toISOString();
  const sources = (o.sources ?? []).map((itemId) => ({ itemId, part: null }));
  const job: GenJob = {
    id: `g_${hex(n)}`, status: o.status ?? "success", mode: o.mode ?? "remix", provider: "mock", model: "mock-1", prompt: `synthetic ${n}`,
    sources, credits: 1, itemId: `u_${hex(n)}`, canvasId: o.canvasId ?? null, nodeId: null, approvalKey: o.approvalKey ?? `a_${hex(n)}`,
    requestedBy: o.requestedBy ?? "user", errorCode: null, createdAt: now, updatedAt: now,
  };
  if (o.canvasId) getStore(scope()).registerCanvas(o.canvasId, o.canvasId);
  if (o.item !== false) {
    const item = {
      ...FIXTURES.image, id: job.itemId, title: `Synthetic result ${n}`, createdAt: now, updatedAt: now,
      provenance: {
        ...FIXTURES.image.provenance,
        generation: { jobId: job.id, mode: job.mode, provider: "mock", model: "mock-1", prompt: job.prompt, sourceItemIds: sources.map((s) => s.itemId), sources, canvasId: job.canvasId },
      },
    } as StashItem;
    getStore(scope()).putItem(item);
  }
  store().putJob(job);
  return job;
}

const estimate = (approvalKey: string): ChatEvent => ({
  type: "estimate",
  callId: "e_syn",
  estimate: { provider: "mock", model: "mock-1", credits: 1, spentToday: 0, dailyCap: 10, allowed: true, reason: null, sendsMedia: [], approvalKey },
});
const shown = (...ids: string[]): ChatEvent => ({
  type: "tool_result", callId: "t_syn", name: "search_library", ok: true, summary: "", error: null,
  items: ids.map((itemId) => ({ itemId, title: "Synthetic", cover: null })),
});

/** A conversation whose first turn priced a result that was then made (number 1). */
async function withResult() {
  const c = store().createConversation("library", "synthetic");
  store().appendMessage({ conversationId: c.id, role: "user", text: "make one" });
  const parentKey = `a_${hex(900 + ++seq)}`;
  store().appendMessage({ conversationId: c.id, role: "assistant", text: "", events: [estimate(parentKey)] });
  const parent = await made({ mode: "generate", approvalKey: parentKey });
  return { id: c.id, parent };
}
async function turn(conversationId: string, ...events: ChatEvent[]) {
  await tick();
  store().appendMessage({ conversationId, role: "user", text: "more" });
  store().appendMessage({ conversationId, role: "assistant", text: "", events });
}
const map = (id: string) => conversationRefMap(scope(), store().listMessages(id)).map((r) => [r.n, r.itemId, r.status, r.source]);

describe("numbers for fixes made from a result card", () => {
  it("a fix gets the next number where it was made; earlier numbers stay, later turns number after it", async () => {
    const { id, parent } = await withResult();
    await turn(id, shown("syn-ref-1"));
    const fix = await made({ sources: [parent.itemId] });
    const before = map(id);
    expect(before).toEqual([
      [1, parent.itemId, "ready", "estimate"],
      [2, "syn-ref-1", "ready", "search"],
      [3, fix.itemId, "ready", "generation"],
    ]);
    expect(map(id)).toEqual(before); // a reload reads the same
    await turn(id, shown("syn-ref-2"), shown(fix.itemId));
    expect(map(id)).toEqual([...before, [4, "syn-ref-2", "ready", "search"]]); // no second number for the fix's image
  });

  it("a fix of a fix is numbered; a failed fix gets none and moves nothing", async () => {
    const { id, parent } = await withResult();
    const failed = await made({ sources: [parent.itemId], status: "failure", item: false });
    const fix = await made({ sources: [parent.itemId] });
    const fixOfFix = await made({ sources: [fix.itemId] });
    expect(map(id).map((r) => r[1])).toEqual([parent.itemId, fix.itemId, fixOfFix.itemId]);
    expect(map(id).some((r) => r[1] === failed.itemId)).toBe(false);
  });

  it("a remix the chat priced and the user ran keeps its estimate's number", async () => {
    const { id, parent } = await withResult();
    const key = `a_${hex(800 + ++seq)}`;
    await turn(id, estimate(key));
    const run = await made({ sources: [parent.itemId], approvalKey: key });
    expect(map(id)).toEqual([
      [1, parent.itemId, "ready", "estimate"],
      [2, run.itemId, "ready", "estimate"],
    ]);
  });

  it("unrelated jobs are not pulled in", async () => {
    const { id, parent } = await withResult();
    await turn(id, shown("syn-ref-1"));
    await made({ sources: ["syn-ref-1"] }); // a remix of a reference, not of a result
    await made({ sources: [parent.itemId], requestedBy: "agent:other" }); // an agent's remix
    await made({ sources: [parent.itemId], canvasId: "syn-canvas-1" }); // a remix onto a canvas frame
    await made({ mode: "generate", sources: [parent.itemId] }); // not a remix
    const other = await withResult();
    await made({ sources: [other.parent.itemId] }); // a fix in another conversation
    expect(map(id).map((r) => r[1])).toEqual([parent.itemId, "syn-ref-1"]);
  });

  it(`at most ${DERIVED_REFS_MAX} fixes are numbered, the oldest; the model's map keeps its own budget`, async () => {
    const { id, parent } = await withResult();
    const fixes: GenJob[] = [];
    for (let i = 0; i < DERIVED_REFS_MAX + 2; i++) fixes.push(await made({ sources: [parent.itemId] }));
    const refs = conversationRefMap(scope(), store().listMessages(id));
    expect(refs).toHaveLength(1 + DERIVED_REFS_MAX);
    expect(refs.at(-1)!.itemId).toBe(fixes[DERIVED_REFS_MAX - 1]!.itemId);
    expect(refsPrompt(refs, () => null, {}, 50)!.items).toHaveLength(50);
  });

  it("a fix made while a turn runs waits for that turn; a card in the reply showing it keeps one number", async () => {
    const { id, parent } = await withResult();
    await tick();
    store().appendMessage({ conversationId: id, role: "user", text: "more" });
    const reply = store().appendMessage({ conversationId: id, role: "assistant", text: "", events: [shown("syn-ref-1")] });
    const run = { runId: "syn-run-1", conversationId: id, closed: false } as unknown as import("@/agent-server/state").LiveRun;
    agentGlobals().runs.set(run.runId, run);
    try {
      const fix = await made({ sources: [parent.itemId] });
      expect(map(id).map((r) => r[1])).toEqual([parent.itemId, "syn-ref-1"]); // not yet: the reply still gains cards
      store().updateReply(id, reply.id, "", [shown("syn-ref-1"), shown("syn-ref-2"), shown(fix.itemId)]);
      run.closed = true;
      expect(map(id)).toEqual([
        [1, parent.itemId, "ready", "estimate"],
        [2, "syn-ref-1", "ready", "search"],
        [3, "syn-ref-2", "ready", "search"],
        [4, fix.itemId, "ready", "search"],
      ]);
      const fixOfFix = await made({ sources: [fix.itemId] });
      expect(map(id).at(-1)).toEqual([5, fixOfFix.itemId, "ready", "generation"]);
    } finally {
      agentGlobals().runs.delete(run.runId);
    }
  });

  it("a fix of a result numbered in a later turn comes after that result", async () => {
    const c = store().createConversation("library", "synthetic");
    store().appendMessage({ conversationId: c.id, role: "user", text: "start" });
    store().appendMessage({ conversationId: c.id, role: "assistant", text: "", events: [shown("syn-ref-1")] });
    const parent = await made({ mode: "generate" }); // run outside the chat, shown in a later turn
    const fix = await made({ sources: [parent.itemId] });
    await turn(c.id, { type: "generation", job: parent });
    expect(map(c.id).map((r) => [r[0], r[1]])).toEqual([[1, "syn-ref-1"], [2, parent.itemId], [3, fix.itemId]]);
  });

  it("a fix made before the conversation started is not pulled in", async () => {
    const parent = await made({ mode: "generate" });
    await made({ sources: [parent.itemId] }); // an older remix of a result this conversation only shows later
    await tick();
    const c = store().createConversation("library", "synthetic");
    store().appendMessage({ conversationId: c.id, role: "user", text: "show it" });
    store().appendMessage({ conversationId: c.id, role: "assistant", text: "", events: [{ type: "generation", job: parent }] });
    expect(map(c.id).map((r) => r[1])).toEqual([parent.itemId]);
  });

  it("a remix another conversation priced, or with more than one source, is not a fix here", async () => {
    const { id, parent } = await withResult();
    const b = store().createConversation("library", "synthetic b");
    store().appendMessage({ conversationId: b.id, role: "user", text: "remix it" });
    const keyB = `a_${hex(700 + ++seq)}`;
    store().appendMessage({ conversationId: b.id, role: "assistant", text: "", events: [estimate(keyB)] });
    await made({ sources: [parent.itemId], approvalKey: keyB }); // chat B priced it; the user ran it there
    await made({ sources: [parent.itemId, "syn-ref-1"] }); // a remix of two sources is not a card's fix
    const fix = await made({ sources: [parent.itemId] });
    expect(map(id).map((r) => r[1])).toEqual([parent.itemId, fix.itemId]);
  });

  it("one malformed stored item does not break the read; the fix is still numbered", async () => {
    const { id, parent } = await withResult();
    const now = new Date().toISOString();
    const bad = `u_${hex(990 + ++seq)}`;
    getStore(scope())
      .prepare("INSERT INTO items (workspace_id, created_by, id, kind, json, created_at, updated_at) VALUES (:workspace, :actor, ?, ?, ?, ?, ?)")
      .run(bad, "image", JSON.stringify({ id: "broken", provenance: { generation: { mode: "remix" } } }), now, now);
    try {
      const fix = await made({ sources: [parent.itemId] });
      const res = await conv.GET(new Request(`${BASE}/api/agent/conversations/${id}?scope=library`), { params: Promise.resolve({ id }) });
      expect(res.status).toBe(200);
      expect(ConversationResponseSchema.parse(await res.json()).refs!.map((r) => r.itemId)).toEqual([parent.itemId, fix.itemId]);
    } finally {
      getStore(scope()).prepare("DELETE FROM items WHERE workspace_id = :workspace AND id = ?").run(bad);
    }
  });

  it("a fix shown in a chat grid keeps that one number when its parent is numbered later", async () => {
    const c = store().createConversation("library", "synthetic");
    store().appendMessage({ conversationId: c.id, role: "user", text: "start" });
    store().appendMessage({ conversationId: c.id, role: "assistant", text: "", events: [shown("syn-ref-1")] });
    const parent = await made({ mode: "generate" });
    const fix = await made({ sources: [parent.itemId] });
    await turn(c.id, { type: "panel", libraryId: "chat", version: 1, source: `root = ItemGrid(["${fix.itemId}"])` });
    await turn(c.id, { type: "generation", job: parent });
    expect(map(c.id).map((r) => [r[0], r[1]])).toEqual([[1, "syn-ref-1"], [2, fix.itemId], [3, parent.itemId]]);
  });

  it("the picked selection and the model's map come from one snapshot, whatever changes during setup", async () => {
    const { id, parent } = await withResult();
    const fix = await made({ sources: [parent.itemId] });
    await turn(id, shown("syn-ref-1"), shown("syn-ref-2"));
    expect(map(id).map((r) => [r[0], r[1]])).toEqual([[1, parent.itemId], [2, fix.itemId], [3, "syn-ref-1"], [4, "syn-ref-2"]]);
    hooks.inspiration = () => getStore(scope()).deleteItem(fix.itemId); // 3 would become syn-ref-2
    try {
      process.env.STASH_CLAUDE_BIN = FAKE("ok");
      const body = { scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [], itemIds: [] }, conversationId: id, message: "use 3", pickedRefs: [3] };
      const events = await ndjson(await chat.POST(post("/api/agent/chat", body))).rest();
      expect(events.find((e) => e.type === "error")).toBeUndefined();
    } finally {
      hooks.inspiration = undefined;
    }
    expect(store().listMessages(id).at(-2)!.context!.itemIds).toEqual(["syn-ref-1"]);
    const refs = untrusted(runs().at(-1)!.stdin).refs as { items: { n: number; itemId: string | null }[] };
    expect(refs.items.find((r) => r.n === 3)!.itemId).toBe("syn-ref-1");
  });

  it("the chat read shows the fix's number and pickedRefs accepts it", async () => {
    const { id, parent } = await withResult();
    const fix = await made({ sources: [parent.itemId] });
    const res = await conv.GET(new Request(`${BASE}/api/agent/conversations/${id}?scope=library`), { params: Promise.resolve({ id }) });
    expect(ConversationResponseSchema.parse(await res.json()).refs!.find((r) => r.n === 2)).toMatchObject({ itemId: fix.itemId, status: "ready" });
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    const body = { scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [], itemIds: [] }, conversationId: id, message: "use 2", pickedRefs: [2] };
    const events = await ndjson(await chat.POST(post("/api/agent/chat", body))).rest();
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect(store().listMessages(id).at(-2)!.context!.itemIds).toEqual([fix.itemId]);
    // The model's map, made while this run is live, carries the fix too.
    const refs = untrusted(runs().at(-1)!.stdin).refs as { items: { n: number; itemId: string | null }[] };
    expect(refs.items.map((r) => [r.n, r.itemId])).toEqual([[1, parent.itemId], [2, fix.itemId]]);
  });
});
