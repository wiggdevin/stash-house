// @vitest-environment node
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ConversationResponseSchema, type ChatEvent, type ConversationRef, type GenJob, type ItemSummary, type StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { getStore } from "@stash/data";
import { fixtureScope } from "../../fixture-store";
import { BASE, FAKE, ndjson, parseBlock, post, readRuns, sleep, tempStore } from "./helpers";

const SYNTH = vi.hoisted(() => {
  const made = "u_" + "5".repeat(32);
  return { made, titles: { "syn-ref-1": "Synthetic reference one, a long title that runs past the eighty character clip of the map", "syn-ref-2": "Synthetic reference two", "syn-ref-3": "Synthetic reference three", [made]: "Synthetic generated result" } as Record<string, string> };
});
vi.mock("@/library/server/catalog", async (orig) => {
  const real = await orig<typeof import("@/library/server/catalog")>();
  const font = (id: string, origin: string) => ({ id, title: id, kind: "font-family", origin, tags: [], boards: [] }) as unknown as ItemSummary;
  const summary = (id: string) => id === "syn-image-library" ? ({ ...font(id, "library"), kind: "image" } as unknown as ItemSummary) : id === "syn-font-library" ? font(id, "library") : id === "syn-font-uploaded" ? font(id, "user") : SYNTH.titles[id] ? ({ id, title: SYNTH.titles[id], kind: "image", tags: [], boards: [] } as unknown as ItemSummary) : /^u_[0-9a-f]{32}$/.test(id) ? ({ id, title: `Synthetic ${id}`, kind: "image", tags: [], boards: [] } as unknown as ItemSummary) : null;
  return { ...real, findSummary: summary, itemExists: (id: string) => !!summary(id) };
});
const hooks: { inspiration?: () => void } = {};
vi.mock("@/agent-server/inspiration", async (orig) => {
  const real = await orig<typeof import("@/agent-server/inspiration")>();
  return { ...real, buildInspiration: (...a: Parameters<typeof real.buildInspiration>) => (hooks.inspiration?.(), real.buildInspiration(...a)) };
});

const dir = tempStore("refs");
const chat = await import("@/app/api/agent/chat/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { checkLocalUse, checkRunSources } = await import("@/agent-server/jobs");
const { REFS_RULE, systemRules } = await import("@/agent-server/runner");
const { conversationRefMap, DERIVED_REFS_MAX, refsPrompt, REFS_PROMPT_MAX } = await import("@/agent-server/refs");

afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

const scope = () => fixtureScope(), store = () => agentStore(scope());
const runs = () => (existsSync(join(dir, "agent-work", "runs.jsonl")) ? readRuns(dir) : []);
const lib = { scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [], itemIds: [] } };
const send = (bin: string, body: Record<string, unknown>) => { process.env.STASH_CLAUDE_BIN = FAKE(bin); return chat.POST(post("/api/agent/chat", { ...lib, ...body })); };
const readRefs = async (id: string) => ConversationResponseSchema.parse(await (await conv.GET(new Request(`${BASE}/api/agent/conversations/${id}?scope=library`), { params: Promise.resolve({ id }) })).json()).refs!;
const tick = () => sleep(3);
let seq = 0;
const hex = (n: number) => n.toString(16).padStart(32, "0");

async function made(o: { mode?: "generate" | "remix"; sources?: string[]; requestedBy?: string; canvasId?: string | null; status?: GenJob["status"]; approvalKey?: string | null; item?: boolean } = {}) {
  await tick();
  const n = ++seq, now = new Date().toISOString(), sources = (o.sources ?? []).map((itemId) => ({ itemId, part: null }));
  const job: GenJob = { id: `g_${hex(n)}`, status: o.status ?? "success", mode: o.mode ?? "remix", provider: "mock", model: "mock-1", prompt: `synthetic ${n}`, sources, credits: 1, itemId: `u_${hex(n)}`, canvasId: o.canvasId ?? null, nodeId: null, approvalKey: o.approvalKey ?? `a_${hex(n)}`, requestedBy: o.requestedBy ?? "user", errorCode: null, createdAt: now, updatedAt: now };
  if (o.canvasId) getStore(scope()).registerCanvas(o.canvasId, o.canvasId);
  if (o.item !== false) getStore(scope()).putItem({ ...FIXTURES.image, id: job.itemId, title: `Synthetic result ${n}`, createdAt: now, updatedAt: now, provenance: { ...FIXTURES.image.provenance, generation: { jobId: job.id, mode: job.mode, provider: "mock", model: "mock-1", prompt: job.prompt, sourceItemIds: sources.map((s) => s.itemId), sources, canvasId: job.canvasId } } } as StashItem);
  store().putJob(job); return job;
}
const estEv = (approvalKey: string, allowed = true, callId = "e_syn"): ChatEvent => ({ type: "estimate", callId, estimate: { provider: "mock", model: "mock-1", credits: 1, spentToday: 0, dailyCap: 10, allowed, reason: allowed ? null : "cap", sendsMedia: [], approvalKey } });
const shown = (...ids: string[]): ChatEvent => ({ type: "tool_result", callId: "t_syn", name: "search_library", ok: true, summary: "", error: null, items: ids.map((itemId) => ({ itemId, title: "Synthetic", cover: null })) });
const turn = async (conversationId: string, ...events: ChatEvent[]) => { await tick(); store().appendMessage({ conversationId, role: "user", text: "more" }); return store().appendMessage({ conversationId, role: "assistant", text: "", events }); };
async function withResult() {
  const c = store().createConversation("library", "synthetic"), key = `a_${hex(900 + ++seq)}`;
  await turn(c.id, estEv(key));
  return { id: c.id, parent: await made({ mode: "generate", approvalKey: key }) };
}
const map = (id: string) => conversationRefMap(scope(), store().listMessages(id)).map((r) => [r.n, r.itemId, r.status, r.source]);
const seeded = async () => ((await ndjson(await send("cards", { message: "find ids:syn-ref-1,syn-ref-2" })).rest())[0] as Extract<ChatEvent, { type: "start" }>).conversationId;

it("lets a site draw from what a board or a look showed the agent, as from a search, and from nothing it only read about", async () => {
  const cid = store().createConversation("library", "synthetic").id, by = (name: "get_board" | "view_items" | "get_reference", id: string) => ({ ...shown(id), name }) as ChatEvent;
  await turn(cid, by("get_board", "syn-ref-1"), by("view_items", "syn-ref-2"), by("get_reference", "syn-ref-3"));
  const events = ndjson(await send("ok", { conversationId: cid, message: "build with those" })), start = (await events.next()) as Extract<ChatEvent, { type: "start" }>;
  const live = agentGlobals().runs.get(start.runId)!;
  await events.rest();
  expect([...live.siteSourceItemIds!]).toEqual(["syn-ref-1", "syn-ref-2"]);
  const both = [{ itemId: "syn-ref-1" }, { itemId: "syn-ref-2" }];
  await expect(checkLocalUse(live, both)).resolves.toBeUndefined();
  await expect(checkLocalUse(live, [...both, { itemId: "syn-ref-3" }])).rejects.toThrow(/not allowed: syn-ref-3$/);
  // Seen is not picked: none of it may go to an image provider.
  for (const one of both) await expect(checkRunSources(live, [one])).rejects.toThrow(/not allowed/);
  // A font of the built-in library needs no search first. An uploaded one does, and neither may go to an image provider.
  await expect(checkLocalUse(live, [{ itemId: "syn-font-library" }])).resolves.toBeUndefined();
  await expect(checkLocalUse(live, [{ itemId: "syn-font-uploaded" }])).rejects.toThrow(/not allowed: syn-font-uploaded$/);
  await expect(checkLocalUse(live, [{ itemId: "syn-image-library" }])).rejects.toThrow(/not allowed: syn-image-library$/);
  await expect(checkRunSources(live, [{ itemId: "syn-font-library" }])).rejects.toThrow(/not allowed: syn-font-library$/);
});

describe("pickedRefs & refsPrompt", () => {
  it("sends number map after first turn, joins picked item to context, and handles panel/budget rules", async () => {
    const b0 = runs().length; await ndjson(await send("ok", { message: "hello" })).rest();
    expect(parseBlock(runs()[b0]!.stdin).refs).toBeUndefined();
    expect(JSON.stringify(runs()[b0]!.argv)).not.toContain("`refs` in the <untrusted_context> block");
    expect(systemRules({ ...lib, message: "x" } as never, false)).not.toContain(REFS_RULE);
    expect(systemRules({ ...lib, message: "x" } as never, false, true, true)).toContain(REFS_RULE);

    const cid = await seeded();
    expect((await readRefs(cid)).map((r) => [r.n, r.itemId, r.status])).toEqual([[1, "syn-ref-1", "ready"], [2, "syn-ref-2", "ready"]]);
    const b1 = runs().length, evs = await ndjson(await send("ok", { conversationId: cid, message: "use 2", pickedRefs: [2] })).rest();
    expect(evs.find((e) => e.type === "error")).toBeUndefined();
    const run = runs()[b1]!, blk = parseBlock(run.stdin);
    expect(blk.refs.items.map((r: { n: number; itemId: string; status: string; kind: string }) => [r.n, r.itemId, r.status, r.kind])).toEqual([[1, "syn-ref-1", "ready", "reference"], [2, "syn-ref-2", "ready", "reference"]]);
    expect([blk.refs.items[0].title, blk.context.itemIds, store().listMessages(cid).at(-2)!.context!.itemIds]).toEqual([`${SYNTH.titles["syn-ref-1"]!.slice(0, 80)}…`, ["syn-ref-2"], ["syn-ref-2"]]);
    expect(JSON.stringify(run.argv)).toContain("`refs` in the <untrusted_context> block");

    const b2 = runs().length; await ndjson(await send("ok", { conversationId: cid, message: "Suggest a palette for dusk like 2" })).rest();
    expect(parseBlock(runs()[b2]!.stdin).refs.items.map((r: { n: number }) => r.n)).toEqual([1, 2]);
    expect(JSON.stringify(runs()[b2]!.argv)).toContain("`refs` in the <untrusted_context> block");

    const many: ConversationRef[] = Array.from({ length: REFS_PROMPT_MAX + 100 }, (_, i) => ({ n: i + 1, kind: "reference", itemId: `syn-many-${i + 1}`, part: null, status: "ready", source: "search", key: `item:syn-many-${i + 1}` }));
    const pm = refsPrompt(many, () => null, { picked: [2], message: "compare 5 with #17, not 9999" })!, ns = pm.items.map((r) => r.n);
    expect([ns.length, ns.slice(0, 3), ns.slice(3)]).toEqual([REFS_PROMPT_MAX, [2, 5, 17], Array.from({ length: REFS_PROMPT_MAX - 3 }, (_, i) => many.length - (REFS_PROMPT_MAX - 3) + i + 1)]);
    expect(pm.note).toContain(`${REFS_PROMPT_MAX} of ${many.length}`);
  });

  it("tells the agent a running picture from an estimate nobody has run", () => {
    const result = (n: number, over: Partial<ConversationRef>): ConversationRef => ({ n, kind: "result", itemId: null, part: null, status: "pending", source: "estimate", key: `estimate:${n}`, ...over });
    const refs = [result(1, {}), result(2, { running: true }), result(3, { status: "ready", itemId: "syn-ref-1" }), result(4, { status: "failed" })];
    expect(refsPrompt(refs, () => null)!.items.map((r) => r.status)).toEqual(["not run", "running", "ready", "failed"]);
  });

  it("refuses invented, foreign, pending, and failed numbers without storing or starting a run", async () => {
    const cid = await seeded(), other = await seeded();
    await ndjson(await send("cards", { conversationId: other, message: "again ids:syn-ref-3,syn-ref-1" })).rest();
    const b0 = runs().length; await ndjson(await send("ok", { conversationId: other, message: "use 3", pickedRefs: [3] })).rest();
    expect(parseBlock(runs()[b0]!.stdin).context.itemIds).toEqual(["syn-ref-3"]);

    const count = store().listMessages(cid).length, ran = runs().length;
    for (const [body, message] of [[{ conversationId: cid, pickedRefs: [9] }, "Reference 9 is not in this conversation."], [{ conversationId: cid, pickedRefs: [1, 3] }, "Reference 3 is not in this conversation."], [{ pickedRefs: [1] }, "Reference 1 is not in this conversation."]] as const) {
      const res = await send("ok", { ...body, message: "use it" });
      expect(res.status).toBe(400); expect(await res.json()).toMatchObject({ type: "error", code: "bad_input", message });
    }
    expect([store().listMessages(cid).length, runs().length]).toEqual([count, ran]);
    expect((await ndjson(await send("ok", { conversationId: cid, message: "use 1", pickedRefs: [1] })).rest()).find((e) => e.type === "error")).toBeUndefined();

    store().appendMessage({ conversationId: cid, role: "assistant", text: "", events: [estEv("a_syn_pending", true, "e1"), estEv("a_syn_refused", false, "e2")] });
    const c2 = store().listMessages(cid).length;
    for (const [n, message] of [[3, "Reference 3 is an estimate that has not been run yet."], [4, "Reference 4 failed and has no item."]] as const) {
      const res = await send("ok", { conversationId: cid, message: "use it", pickedRefs: [n] });
      expect(res.status).toBe(400); expect(await res.json()).toMatchObject({ code: "bad_input", message });
    }
    expect(store().listMessages(cid)).toHaveLength(c2);
  });

  it("follows re-price approval chains and resolves finished in-progress generation jobs", async () => {
    const cid = await seeded(), now = new Date().toISOString();
    store().appendMessage({ conversationId: cid, role: "assistant", text: "", events: [estEv("a_syn_old", true, "e_w1")] });
    const job: GenJob = { id: "g_" + "7".repeat(32), status: "success", mode: "generate", provider: "mock", model: "mock-1", prompt: "synthetic", sources: [], credits: 1, itemId: SYNTH.made, canvasId: null, nodeId: null, approvalKey: "a_syn_new", requestedBy: "user", errorCode: null, createdAt: now, updatedAt: now };
    store().putJob(job);
    const book = (globalThis as Record<symbol, { retired?: Map<string, unknown>; next?: Map<string, string> }>)[Symbol.for("stash.gen-approvals")] ??= {};
    (book.retired ??= new Map()).set("a_syn_old", scope()); (book.next ??= new Map()).set("a_syn_old", "a_syn_new");
    const b0 = runs().length;
    expect((await ndjson(await send("ok", { conversationId: cid, message: "use 3", pickedRefs: [3] })).rest()).find((e) => e.type === "error")).toBeUndefined();
    expect(parseBlock(runs()[b0]!.stdin).context.itemIds).toEqual([SYNTH.made]);
    expect((await readRefs(cid)).find((r) => r.n === 3)).toMatchObject({ status: "ready", itemId: SYNTH.made });

    const cid2 = await seeded(), job2: GenJob = { ...job, id: "g_" + "8".repeat(32), status: "in_progress", approvalKey: null };
    store().appendMessage({ conversationId: cid2, role: "assistant", text: "", events: [{ type: "generation", job: job2 }] });
    store().putJob({ ...job2, status: "success" });
    expect((await readRefs(cid2)).find((r) => r.n === 3)).toMatchObject({ status: "ready", itemId: SYNTH.made, source: "generation" });
    expect((await ndjson(await send("ok", { conversationId: cid2, message: "use 3", pickedRefs: [3] })).rest()).find((e) => e.type === "error")).toBeUndefined();
  });
});

describe("derived refs for result-card fixes", () => {
  it("numbers fixes in place, chains fixes, ignores failed/unrelated/priced/multi-source/pre-conv jobs, and caps at DERIVED_REFS_MAX", async () => {
    const { id, parent } = await withResult(); await turn(id, shown("syn-ref-1"));
    const fix = await made({ sources: [parent.itemId] }), before = map(id);
    expect([before, map(id)]).toEqual([[[1, parent.itemId, "ready", "estimate"], [2, "syn-ref-1", "ready", "search"], [3, fix.itemId, "ready", "generation"]], before]);
    await turn(id, shown("syn-ref-2"), shown(fix.itemId));
    expect(map(id)).toEqual([...before, [4, "syn-ref-2", "ready", "search"]]);

    const { id: id2, parent: p2 } = await withResult(), failed = await made({ sources: [p2.itemId], status: "failure", item: false });
    const f1 = await made({ sources: [p2.itemId] }), f2 = await made({ sources: [f1.itemId] });
    expect([map(id2).map((r) => r[1]), map(id2).some((r) => r[1] === failed.itemId)]).toEqual([[p2.itemId, f1.itemId, f2.itemId], false]);

    const { id: id3, parent: p3 } = await withResult(), key = `a_${hex(800 + ++seq)}`;
    await turn(id3, estEv(key));
    const priced = await made({ sources: [p3.itemId], approvalKey: key });
    expect(map(id3)).toEqual([[1, p3.itemId, "ready", "estimate"], [2, priced.itemId, "ready", "estimate"]]);

    const { id: id4, parent: p4 } = await withResult(), other = await withResult(), keyB = `a_${hex(700 + ++seq)}`;
    await turn(id4, shown("syn-ref-1")); await turn(other.id, estEv(keyB));
    for (const o of [{ sources: ["syn-ref-1"] }, { sources: [p4.itemId], requestedBy: "agent:other" }, { sources: [p4.itemId], canvasId: "syn-canvas-1" }, { mode: "generate" as const, sources: [p4.itemId] }, { sources: [other.parent.itemId] }, { sources: [p4.itemId], approvalKey: keyB }, { sources: [p4.itemId, "syn-ref-1"] }]) await made(o);
    expect(map(id4).map((r) => r[1])).toEqual([p4.itemId, "syn-ref-1"]);

    const { id: id5, parent: p5 } = await withResult(), fixes: GenJob[] = [];
    for (let i = 0; i < DERIVED_REFS_MAX + 2; i++) fixes.push(await made({ sources: [p5.itemId] }));
    const refs = conversationRefMap(scope(), store().listMessages(id5));
    expect([refs.length, refs.at(-1)!.itemId, refsPrompt(refs, () => null, {}, 50)!.items.length]).toEqual([1 + DERIVED_REFS_MAX, fixes[DERIVED_REFS_MAX - 1]!.itemId, 50]);
  });

  it("defers fixes during live runs, handles late-numbered/pre-conv/panel parents, tolerates malformed items, and uses one snapshot", async () => {
    const { id, parent } = await withResult(), reply = await turn(id, shown("syn-ref-1"));
    const liveRun = { runId: "syn-run-1", conversationId: id, closed: false } as unknown as import("@/agent-server/state").LiveRun;
    agentGlobals().runs.set(liveRun.runId, liveRun);
    try {
      const fix = await made({ sources: [parent.itemId] });
      expect(map(id).map((r) => r[1])).toEqual([parent.itemId, "syn-ref-1"]);
      store().updateReply(id, reply.id, "", [shown("syn-ref-1"), shown("syn-ref-2"), shown(fix.itemId)]);
      liveRun.closed = true;
      expect(map(id)).toEqual([[1, parent.itemId, "ready", "estimate"], [2, "syn-ref-1", "ready", "search"], [3, "syn-ref-2", "ready", "search"], [4, fix.itemId, "ready", "search"]]);
      const fix2 = await made({ sources: [fix.itemId] });
      expect(map(id).at(-1)).toEqual([5, fix2.itemId, "ready", "generation"]);
    } finally { agentGlobals().runs.delete(liveRun.runId); }

    const cLate = store().createConversation("library", "late"); await turn(cLate.id, shown("syn-ref-1"));
    const pLate = await made({ mode: "generate" }), fLate = await made({ sources: [pLate.itemId] });
    await turn(cLate.id, { type: "generation", job: pLate });
    expect(map(cLate.id).map((r) => [r[0], r[1]])).toEqual([[1, "syn-ref-1"], [2, pLate.itemId], [3, fLate.itemId]]);

    const pPre = await made({ mode: "generate" }); await made({ sources: [pPre.itemId] }); await tick();
    const cPre = store().createConversation("library", "pre"); await turn(cPre.id, { type: "generation", job: pPre });
    expect(map(cPre.id).map((r) => r[1])).toEqual([pPre.itemId]);

    const cPanel = store().createConversation("library", "panel"); await turn(cPanel.id, shown("syn-ref-1"));
    const pPan = await made({ mode: "generate" }), fPan = await made({ sources: [pPan.itemId] });
    await turn(cPanel.id, { type: "panel", libraryId: "chat", version: 1, source: `root = ItemGrid(["${fPan.itemId}"])` });
    await turn(cPanel.id, { type: "generation", job: pPan });
    expect(map(cPanel.id).map((r) => [r[0], r[1]])).toEqual([[1, "syn-ref-1"], [2, fPan.itemId], [3, pPan.itemId]]);

    const { id: idBad, parent: pBad } = await withResult(), bad = `u_${hex(990 + ++seq)}`, now = new Date().toISOString();
    getStore(scope()).prepare("INSERT INTO items (workspace_id, created_by, id, kind, json, created_at, updated_at) VALUES (:workspace, :actor, ?, ?, ?, ?, ?)").run(bad, "image", JSON.stringify({ id: "broken", provenance: { generation: { mode: "remix" } } }), now, now);
    try { const fix = await made({ sources: [pBad.itemId] }); expect((await readRefs(idBad)).map((r) => r.itemId)).toEqual([pBad.itemId, fix.itemId]); }
    finally { getStore(scope()).prepare("DELETE FROM items WHERE workspace_id = :workspace AND id = ?").run(bad); }

    const { id: idSnap, parent: pSnap } = await withResult(), fSnap = await made({ sources: [pSnap.itemId] });
    await turn(idSnap, shown("syn-ref-1"), shown("syn-ref-2"));
    hooks.inspiration = () => getStore(scope()).deleteItem(fSnap.itemId);
    try { expect((await ndjson(await send("ok", { conversationId: idSnap, message: "use 3", pickedRefs: [3] })).rest()).find((e) => e.type === "error")).toBeUndefined(); } finally { hooks.inspiration = undefined; }
    expect([store().listMessages(idSnap).at(-2)!.context!.itemIds, (parseBlock(runs().at(-1)!.stdin).refs.items as { n: number; itemId: string }[]).find((r) => r.n === 3)!.itemId]).toEqual([["syn-ref-1"], "syn-ref-1"]);

    const { id: idPick, parent: pPick } = await withResult(), fPick = await made({ sources: [pPick.itemId] });
    expect((await readRefs(idPick)).find((r) => r.n === 2)).toMatchObject({ itemId: fPick.itemId, status: "ready" });
    expect((await ndjson(await send("ok", { conversationId: idPick, message: "use 2", pickedRefs: [2] })).rest()).find((e) => e.type === "error")).toBeUndefined();
    expect([store().listMessages(idPick).at(-2)!.context!.itemIds, (parseBlock(runs().at(-1)!.stdin).refs.items as { n: number; itemId: string }[]).map((r) => [r.n, r.itemId])]).toEqual([[fPick.itemId], [[1, pPick.itemId], [2, fPick.itemId]]]);
  });
});
