// @vitest-environment node
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatEventSchema, ChatRequestSchema, type ChatEvent } from "@stash/schema";
import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
import { FAKE, ndjson, post, sleep, tempStore } from "./helpers";

const dir = tempStore("angle");
// An empty library of its own, so the test needs no reference library.
mkdirSync(join(dir, "home")); process.env.STASH_DATA_HOME = join(dir, "home");
writeFileSync(join(dir, "home", "library.json"), JSON.stringify({ version: 1, generated: "2026-01-01T00:00:00Z", boards: [], items: [] }));
const { buildUserItem, getStore, saveUpload } = await import("@stash/data");
const { createFrame, LOCAL, listItemNodes, placeItem, PLACEMENT_GAP, remove } = await import("@stash/doc");
const chat = await import("@/app/api/agent/chat/route");
const { asksAnotherAngle } = await import("@/agent-server/angle");
const { codexProvider } = await import("@/agent-server/providers/codex");
const { solidPng } = await import("@/agent-server/providers/mock");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");

const ASK = "show me this from another angle";
let sync: Awaited<ReturnType<typeof startTestSync>>, seq = 0;
const ran = vi.fn();
beforeAll(async () => { sync = await startTestSync({ dbPath: join(dir, "canvas.db") }); process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`; });
beforeEach(() => {
  vi.stubEnv("STASH_GEN_PROVIDER", "codex"); vi.stubEnv("STASH_CLAUDE_BIN", FAKE("ok")); ran.mockClear();
  vi.spyOn(codexProvider, "run").mockImplementation(async (input) => { ran(input); return { bytes: solidPng(300, 200, [9, 9, 9]), mime: "image/png", width: 300, height: 200, model: "codex-images", credits: 0 }; });
});
afterEach(async () => { await settleJobs(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
afterAll(async () => { await sync.stop(); rmSync(dir, { recursive: true, force: true }); });

const image = (title: string) => {
  const store = getStore(fixtureScope()), media = saveUpload(solidPng(300, 200, [++seq, 2, 3]), store);
  return store.putItem(buildUserItem({ kind: "image", title, owned: true, payload: { media: { root: "store", path: media.path }, width: 300, height: 200 } })).id;
};
const canvas = () => { const id = `angle-${++seq}`; fixtureScope(id); return id; };
const put = (canvasId: string, itemId: string, x: number, origin = LOCAL as never, width = 300) => withFixtureDoc(sync.hocuspocus, canvasId, (doc) => {
  const id = placeItem(doc, { itemId, itemKind: "image", x, y: 50, width, height: 200, cache: { title: "Pic", cover: null, width: 300, height: 200 } }, origin);
  if (String(origin).startsWith("agent:")) doc.transact(() => (doc.getMap("artboards").get(id) as { set(k: string, v: unknown): void }).set("createdBy", origin), origin);
  return id;
});
const nodes = (canvasId: string) => withFixtureDoc(sync.hocuspocus, canvasId, listItemNodes);
const body = (canvasId: string, o: { message?: string; conversationId?: string; context?: object } & Record<string, unknown> = {}) => {
  const { context, ...rest } = o;
  return { scope: { type: "canvas", canvasId }, message: ASK, ...rest, context: { surface: "canvas", selectedNodeIds: [], itemIds: [], ...context } };
};
const send = async (canvasId: string, o: Parameters<typeof body>[1] = {}) => {
  const res = await chat.POST(post("/api/agent/chat", body(canvasId, o)));
  expect(res.status).toBe(200);
  const events = await ndjson(res).rest();
  for (const e of events) ChatEventSchema.parse(e);
  return events;
};
const of = <T extends ChatEvent["type"]>(events: ChatEvent[], type: T) => events.filter((e): e is Extract<ChatEvent, { type: T }> => e.type === type);
const driverRan = () => existsSync(join(dir, "agent-work", "runs.jsonl"));
const started = (events: ChatEvent[]) => of(events, "estimate")[0]!;

describe("which messages start another angle", () => {
  const asks = (message: string, extra: object = {}) => asksAnotherAngle(ChatRequestSchema.parse({ ...body("main", { message }), ...extra }));
  it.each([ASK, "Show me this from another angle.", "this image from a different angle", "Can you show me that photo from a new camera angle please?", "can i see it from another perspective?", "another angle of this shot", "Give me another angle", "I’d like to see this from another angle"])("starts: %s", (m) => expect(asks(m)).toBe(true));
  it.each([
    "how do I show this from another angle?", "how would this look from another angle?", "don't show me this from another angle", "show me this from another angle but at night",
    "show me this from three other angles", "another angle", "never mind another angle of this", "write a prompt for another angle of this", "show me this from another angle and delete the original", "what does it mean to see this from another angle?",
  ])("leaves to the agent: %s", (m) => expect(asks(m)).toBe(false));
  it("leaves messages that carry anything else, other scopes, modes and providers to the agent", () => {
    const ctx = { surface: "canvas", selectedNodeIds: ["n1"], itemIds: [] };
    expect(asks(ASK, { parallel: true, context: ctx })).toBe(false);
    expect(asks(ASK, { pickedRefs: [1] })).toBe(false);
    expect(asks(ASK, { mark: { frameId: "f", width: 100, height: 100, x: 1, y: 1 } })).toBe(false);
    expect(asks(ASK, { context: { ...ctx, siteStart: { frameId: "f", makeId: null } } })).toBe(false);
    expect(asks(ASK, { context: { ...ctx, selectedNodeIds: [], itemIds: ["someone-elses"] } })).toBe(false);
    expect(asks(ASK, { scope: { type: "library" } })).toBe(false);
    vi.stubEnv("STASH_AUTH_MODE", "google"); expect(asks(ASK)).toBe(false); vi.stubEnv("STASH_AUTH_MODE", "open");
    for (const p of ["mock", "higgsfield", "kie"]) { vi.stubEnv("STASH_GEN_PROVIDER", p); expect(asks(ASK)).toBe(false); }
  });
});

describe("another angle through the chat", () => {
  it("makes the selected image's new angle to its right, then uses that result for the next ask", async () => {
    const id = canvas(), a = image("A"), b = image("B"), left = await put(id, a, 0); await put(id, b, 2000);
    const before = (await nodes(id)).find((n) => n.id === left);
    const events = await send(id, { context: { selectedNodeIds: [left], itemIds: [a] } }), card = started(events);
    expect(events.map((e) => e.type)).toEqual(["start", "estimate", "text", "done"]);
    expect(card).toMatchObject({ started: true, estimate: { provider: "codex", credits: 0 }, request: { mode: "remix", model: "codex-images", sources: [{ itemId: a }], canvas: { canvasId: id, x: 150.5 + PLACEMENT_GAP, y: 50, align: "left" } } });
    const conversationId = of(events, "done")[0]!.conversationId, store = agentStore(fixtureScope()), job = store.findJobByApprovalKey(card.estimate.approvalKey!)!;
    expect(job).toMatchObject({ requestedBy: "user", canvasId: id, credits: 0, sources: [{ itemId: a }] });
    await settleJobs();
    expect(store.getJob(job.id)?.status).toBe("success");
    const after = await nodes(id), made = after.find((n) => n.id === job.nodeId)!;
    expect([after.length, after.find((n) => n.id === left)]).toEqual([3, before]);
    expect(made.top).toBe(50); expect(Math.abs(made.left - made.width / 2 - 150.5 - PLACEMENT_GAP)).toBeLessThan(1);
    expect(store.listMessages(conversationId).map((m) => [m.role, m.events.map((e) => e.type)])).toEqual([["user", []], ["assistant", ["start", "estimate"]]]);
    expect([agentGlobals().runs.size, agentGlobals().busy.has(`canvas:${id}`), driverRan()]).toEqual([0, false, false]);

    const again = await send(id, { conversationId });
    expect(started(again).request?.sources).toEqual([{ itemId: job.itemId }]);
    await settleJobs();
    expect(ran).toHaveBeenCalledTimes(2);
  });

  it("asks, and never uses an older or unrelated picture, when the newest result is gone", async () => {
    const id = canvas(), a = image("A"), left = await put(id, a, 0);
    const first = await send(id), conversationId = of(first, "done")[0]!.conversationId; await settleJobs();
    const second = await send(id, { conversationId }); await settleJobs();
    const job = agentStore(fixtureScope()).findJobByApprovalKey(started(second).estimate.approvalKey!)!;
    await withFixtureDoc(sync.hocuspocus, id, (doc) => remove(doc, [job.nodeId!], LOCAL));
    const asked = async () => { const e = await send(id, { conversationId }); expect(e.map((x) => x.type)).toEqual(["start", "text", "done"]); };
    await asked(); // The first result and the original are both still here.
    const rest = (await nodes(id)).map((n) => n.id).filter((n) => n !== left);
    await withFixtureDoc(sync.hocuspocus, id, (doc) => remove(doc, rest, LOCAL));
    await asked(); // Only the original is left.
    expect(ran).toHaveBeenCalledTimes(2);
  });

  it("stays in the source's row when its edge is a fraction of a pixel", async () => {
    for (const [x, width] of [[0.1, 300.1], [1 / 3, 333.3], [1234.567, 271.83], [-987.65, 412.7], [100.7, 199.9], [5000.3, 640.6]] as const) {
      const id = canvas(), a = image("Fraction"), left = await put(id, a, x, undefined, width), card = started(await send(id));
      await settleJobs();
      const all = await nodes(id), src = all.find((n) => n.id === left)!, made = all.find((n) => n.id !== left)!;
      const gap = made.left - made.width / 2 - (src.left + src.width / 2);
      expect(made.top, `x ${x}, width ${width}`).toBe(src.top);
      expect(gap).toBeGreaterThanOrEqual(PLACEMENT_GAP - 0.5); expect(gap).toBeLessThan(PLACEMENT_GAP + 1.5);
      expect(card.request?.canvas?.x).toBe(src.left + src.width / 2 + PLACEMENT_GAP + 0.5);
    }
  });

  it("uses the only image, and ignores ones an agent chose unless selected", async () => {
    const id = canvas(), a = image("Only"), b = image("Agent's"); await put(id, a, 0); const other = await put(id, b, 2000, "agent:chat.c_x" as never);
    expect(started(await send(id)).request?.sources).toEqual([{ itemId: a }]);
    await settleJobs();
    expect(started(await send(id, { context: { selectedNodeIds: [other], itemIds: [b] } })).request?.sources).toEqual([{ itemId: b }]);
  });

  it("asks for one image, and starts nothing, when it is not clear which", async () => {
    const id = canvas(), a = image("A"), b = image("B"), n1 = await put(id, a, 0), n2 = await put(id, b, 2000);
    const frame = await withFixtureDoc(sync.hocuspocus, id, (doc) => createFrame(doc, { name: "F", makeType: "ad", x: 0, y: 3000, width: 400, height: 400 } as never, LOCAL));
    for (const context of [{}, { selectedNodeIds: [n1, n2], itemIds: [a, b] }, { selectedNodeIds: [typeof frame === "string" ? frame : "f"] }, { selectedNodeIds: ["gone"] }, { selectedNodeIds: [n1], itemIds: [b] }]) {
      const events = await send(id, { context });
      expect(events.map((e) => e.type)).toEqual(["start", "text", "done"]);
      expect(of(events, "done")[0]!.answer).toMatch(/Select one image outside a frame/);
    }
    expect([ran.mock.calls.length, (await nodes(id)).length]).toEqual([0, 2]);
  });

  it("reports a refused start without a card, and frees the canvas", async () => {
    const id = canvas(), a = image("A"); await put(id, a, 0);
    vi.spyOn(codexProvider, "estimate").mockResolvedValue({ credits: 1 });
    const priced = await send(id);
    expect(priced.map((e) => e.type)).toEqual(["start", "error"]);
    expect([ran.mock.calls.length, agentGlobals().runs.size, agentGlobals().busy.size]).toEqual([0, 0, 0]);
  });

  it("keeps the card of a job accepted just before Stop", async () => {
    const id = canvas(), a = image("A"); await put(id, a, 0);
    const store = agentStore(fixtureScope()), ctl = new AbortController(), proto = Object.getPrototypeOf(store) as { reserveSpend(...a: unknown[]): boolean }, real = proto.reserveSpend;
    vi.spyOn(proto, "reserveSpend").mockImplementation(function (this: unknown, ...args: unknown[]) { ctl.abort(); return real.apply(this, args); });
    const { runChat } = await import("@/agent-server/runner");
    const queue = runChat(fixtureScope(), ChatRequestSchema.parse(body(id)), { apiBase: "http://127.0.0.1:5351", signal: ctl.signal });
    for await (const _ of { [Symbol.asyncIterator]: () => queue as unknown as AsyncIterator<ChatEvent> }) { /* drain */ }
    const reply = () => store.listMessages(queue.conversationId).at(-1)!.events.map((e) => e.type);
    for (let i = 0; i < 100 && !reply().includes("estimate"); i++) await sleep(20);
    expect(reply()).toEqual(["start", "estimate", "error"]);
  });

  it("leaves every other message to the agent", async () => {
    const id = canvas(), a = image("A"); await put(id, a, 0);
    const events = await send(id, { message: "how do I show this from another angle?" });
    expect([of(events, "estimate").length, ran.mock.calls.length, driverRan()]).toEqual([0, 0, true]);
  });
});
