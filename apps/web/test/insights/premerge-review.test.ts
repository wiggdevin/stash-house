// @vitest-environment node
// Review of the combined branch before release: worker resilience, undo of a picture, slow-model image search,
// ranked paging from a server-rendered first page, and smart boards as save targets.
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { StashItem } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import { fakeOllama, syntheticImage } from "./fake-ollama";
import { saver, useInsightHome } from "./flow-kit";

useInsightHome("premerge");
const data = await import("@stash/data");
const worker = await import("@/insights-server/worker");
const { requeueIfMediaChanged } = await import("@/insights-server/media");
const { analyzeImageBytes } = await import("@/insights-server/analyze");
const { setOllamaTransport, modelState } = await import("@/insights-server/ollama");
const { listItems } = await import("@/library/server/catalog");
const { assistantBoard } = await import("@/assistant-server/view");
const { saveImageUrl } = await import("@/assistant-server/saves");
const { allBoards } = await import("@/library/server/catalog");

const fake = fakeOllama(), scope = fixtureScope(), RED = syntheticImage("E8552A", "F2A03C"), BLUE = syntheticImage("2A5BE8", "3C7AF2");
const db = () => data.getIdentityStore().db, row = (id: string) => data.readInsightRow(db(), scope.workspaceId, id);
const pass = async (catchUp = false) => { db().exec("UPDATE item_insights SET next_at=0"); return worker.runInsightsPass({ db: db(), transport: fake.transport, catchUp }); };
let save: (title: string, bytes: Uint8Array) => StashItem;
beforeAll(async () => { save = await saver(scope); });
beforeEach(() => setOllamaTransport(fake.transport));
afterAll(async () => { await worker.stopInsightsWorker(); setOllamaTransport(null); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("a library packet that cannot be read is skipped: its insight stays and every other item is analysed", async () => {
  data.enqueueInsight(db(), data.LIBRARY_INSIGHT_SCOPE, "lib-red", "k", 1);
  const x = save("(bad packet) Pinterest", RED), spy = vi.spyOn(data.getLibrary(), "item").mockImplementation(() => { throw new Error("bad packet"); });
  try {
    await expect(worker.discoverInsights(db(), { catchUp: true })).resolves.toMatchObject({ pruned: 0 });
    expect(spy).toHaveBeenCalled();
    expect(data.readInsightRow(db(), data.LIBRARY_INSIGHT_SCOPE, "lib-red")).not.toBeNull();
  } finally { spy.mockRestore(); }
  await pass();
  expect(row(x.id)?.status).toBe("ready");
});

it("a discovery pass that fails does not hold up queued work", async () => {
  vi.stubEnv("STASH_INSIGHTS_CATCHUP", "1");
  const x = save("(failing discovery) Pinterest", RED);
  db().exec("UPDATE item_insights SET next_at=0");
  const spy = vi.spyOn(data.getLibrary(), "summaries").mockImplementation(() => { throw new Error("no summaries"); }), warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    worker.startInsightsWorker({ force: true });
    await vi.waitFor(() => expect(row(x.id)?.status).toBe("ready"), { timeout: 8000 });
    expect(spy).toHaveBeenCalledTimes(1);
  } finally { await worker.stopInsightsWorker(); spy.mockRestore(); warn.mockRestore(); vi.stubEnv("STASH_INSIGHTS_CATCHUP", ""); }
}, 15_000);

it("undoing a picture replacement drops what was read from the other picture, and the first one is read again", async () => {
  const store = data.getStore(scope), a = save("(first) Pinterest", RED), b = save("(second) Pinterest", BLUE);
  await pass();
  expect([row(a.id)?.caption?.title, row(b.id)?.caption?.title]).toEqual(["Sunset over a calm ocean", "Blue bicycle on a city street"]);
  const { change } = data.updateItemWithChange(store, { ...a, payload: b.payload, cover: b.cover } as StashItem);
  requeueIfMediaChanged(store, store.getItem(a.id)!);
  await pass();
  expect(row(a.id)?.caption?.title).toBe("Blue bicycle on a city street");
  data.revertAgentChange(store, change);
  expect(row(a.id)).toMatchObject({ status: "pending", caption: null, pixels: null, embedding: null });
  await pass();
  expect(row(a.id)).toMatchObject({ status: "ready", caption: { title: "Sunset over a calm ocean" } });
});

it("an item that cannot be read while it is worked on keeps what was read from its picture, and is tried again", async () => {
  const a = save("(damaged) Pinterest", RED);
  await pass();
  const before = row(a.id)!, json = data.readItemJson(db(), scope.workspaceId, a.id)!;
  const put = (text: string) => db().prepare("UPDATE items SET json=? WHERE workspace_id=? AND id=?").run(text, scope.workspaceId, a.id);
  db().prepare("UPDATE item_insights SET status='pending' WHERE workspace_id=? AND item_id=?").run(scope.workspaceId, a.id);
  put("{ damaged");
  try {
    await pass();
    expect(row(a.id)).toMatchObject({ status: "pending", pixels: before.pixels, caption: before.caption, lastError: "item could not be read" });
  } finally { put(json); }
  await pass();
  expect(row(a.id)).toMatchObject({ status: "ready", caption: before.caption });
});

it("undoing a new video under the same poster keeps the analysis of that poster", async () => {
  const store = data.getStore(scope), a = save("(poster) Pinterest", RED), b = save("(other) Pinterest", BLUE);
  const media = (a.payload as { media: unknown }).media, other = (b.payload as { media: unknown }).media;
  const video = data.updateItemWithChange(store, { ...a, kind: "video", payload: { media: other, poster: media, width: 96, height: 64, durationS: 1, chapters: [] } } as unknown as StashItem).item;
  requeueIfMediaChanged(store, store.getItem(a.id)!);
  await pass();
  expect(row(a.id)?.status).toBe("ready");
  const { change } = data.updateItemWithChange(store, { ...video, payload: { ...video.payload, media } } as unknown as StashItem);
  data.revertAgentChange(store, change);
  expect(row(a.id)).toMatchObject({ status: "ready", caption: { title: "Sunset over a calm ocean" } });
});

it("undoing a title edit keeps the analysis", async () => {
  const store = data.getStore(scope), a = save("(title) Pinterest", RED);
  await pass();
  const { change } = data.updateItemWithChange(store, { ...a, title: "Mine" });
  data.revertAgentChange(store, change);
  expect(row(a.id)?.status).toBe("ready");
});

it("a slow model never holds an image search: the pixel result stands alone, and the model is not called down", async () => {
  setOllamaTransport((req) => new Promise((_, reject) => req.signal!.addEventListener("abort", () => reject(req.signal!.reason), { once: true })));
  const features = await analyzeImageBytes(RED, { caption: true, modelMs: 50 });
  expect([features.palette.length > 0, features.descriptor.length > 0, features.caption, features.embedding]).toEqual([true, true, null, null]);
  expect(modelState().state).not.toBe("down");
});

it("a ranked first page rendered with unset filters pages on with the plain query", async () => {
  const store = data.getStore(scope);
  save("(page 1) Pinterest", RED); save("(page 2) Pinterest", RED);
  await pass();
  const first = listItems({ nearColor: "#e8552a", limit: 1, kind: undefined, q: undefined, board: undefined } as never, store);
  expect(first.nextCursor).toMatch(/^r1\./);
  expect(listItems({ nearColor: "#e8552a", limit: 1, cursor: first.nextCursor! } as never, store).items).toHaveLength(1);
});

it("a smart board is listed as smart, and saving to it is refused before anything is fetched", async () => {
  const store = data.getStore(scope), smart = data.createSmartBoard(store, { title: "Reds" }, JSON.stringify({ q: "red" })), plain = store.createBoard({ title: "Plain" });
  const kinds = new Map(allBoards(store).map(assistantBoard).map((b) => [b.id, b.kind]));
  expect([kinds.get(smart.id), kinds.get(plain.id)]).toEqual(["smart", "user"]);
  const resolve = vi.fn(async () => []), { credential } = data.createCredential(store, { kind: "assistant", name: "Test client", scopes: ["library:read", "saves:create"] });
  const refused = await saveImageUrl(store, credential, { url: "http://img.test/a.png", boardId: smart.id }, { switchedOn: true, fetch: { resolve } });
  expect([refused.status, (refused.body as { error: string }).error.includes("smart board"), resolve.mock.calls.length]).toEqual([409, true, 0]);
});
