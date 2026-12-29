// @vitest-environment node
import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { withFixtureDoc } from "../../../../sync/test/fixture";
import { FAKE, ndjson, parseBlock, post, readRuns, startSyncHttp, systemArg, tempStore, withApproval } from "./helpers";

const dir = tempStore("dock-intent");
fixtureScope("intent-empty", "intent-rules", "longerr");
const { createFrame, listFrames, placeItem, remove, resizeFrame, showSitePages } = await import("@stash/doc");
const { getStore, MakeStore } = await import("@stash/data");
const chat = await import("@/app/api/agent/chat/route");
const generate = await import("@/app/api/generate/route");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const makes = await import("@/app/api/makes/route");
const makeOne = await import("@/app/api/makes/[makeId]/route");
const siteState = await import("@/app/api/makes/[makeId]/site/route");
const siteBuild = await import("@/app/api/makes/[makeId]/site/build/route");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { checkRunSources } = await import("@/agent-server/jobs");
const { checkSiteRunItems } = await import("@/maker/site/route-kit");
const { localDay } = await import("@/agent-server/costs");
const { findItem, listItems } = await import("@/library/server/catalog");
const { isPlaceholderItem, recentSourceSet } = await import("@/agent-server/placeholders");
const { resolveSiteMedia } = await import("@/maker/site/resolve");

let srv: Awaited<ReturnType<typeof startSyncHttp>>;
async function route(req: Request): Promise<Response | null> {
  const path = new URL(req.url).pathname, p = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
  if (path === "/api/makes" && req.method === "POST") return makes.POST(req);
  let m = /^\/api\/makes\/([^/]+)$/.exec(path); if (m && req.method === "DELETE") return makeOne.DELETE(req, p(m[1]!));
  m = /^\/api\/makes\/([^/]+)\/site$/.exec(path); if (m) return siteState.GET(req, p(m[1]!));
  m = /^\/api\/makes\/([^/]+)\/site\/build$/.exec(path); return m ? siteBuild.POST(req, p(m[1]!)) : null;
}

beforeAll(async () => { process.env.STASH_GEN_DAILY_CAP = "20"; srv = await startSyncHttp(dir, route); });
afterAll(async () => { await settleJobs(); await srv.stop(); rmSync(dir, { recursive: true, force: true }); });

const runs = () => readRuns(dir);
const send = (bin: string, canvasId: string, opts: { conversationId?: string; selectedNodeIds?: string[]; itemIds?: string[]; message?: string; allowGeneration?: boolean } = {}, signal?: AbortSignal) => {
  fixtureScope(canvasId); process.env.STASH_CLAUDE_BIN = FAKE(bin);
  return chat.POST(post(`${srv.origin}/api/agent/chat`, {
    scope: { type: "canvas", canvasId }, message: opts.message ?? "Make the mobile site now of the prompt you created.",
    context: { surface: "canvas", selectedNodeIds: opts.selectedNodeIds ?? [], itemIds: opts.itemIds ?? [] },
    ...(opts.conversationId ? { conversationId: opts.conversationId } : {}), ...(opts.allowGeneration ? { allowGeneration: true } : {}),
  }, {}, signal));
};
const mockImage = async (prompt: string) => {
  const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt, maxCredits: 1, sources: [] })));
  expect(res.status).toBe(202);
  const { job } = (await res.json()) as { job: { itemId: string; provider: string } };
  expect(job.provider).toBe("mock"); await settleJobs(); return job.itemId;
};
const buildOf = (events: ChatEvent[]) => {
  const r = events.find((e): e is Extract<ChatEvent, { type: "tool_result" }> => e.type === "tool_result" && e.name === "build_site");
  expect(r?.ok, r?.error ?? JSON.stringify(events)).toBe(true); return r!;
};
const siteFrames = (canvasId: string) => withFixtureDoc(srv.sync.hocuspocus, canvasId, (doc) => listFrames(doc).filter((f) => f.makeType === "site"));
const makeOf = (makeId: string) => new MakeStore(getStore(fixtureScope())).get(makeId)!;
const noLibrary = process.env.STASH_CI_NO_LIBRARY === "1";

describe("mock results are placeholders, never real agent references", () => {
  const CANVAS = "intent-mock";
  let mockItem = "", mockNode = "";

  beforeAll(async () => {
    mockItem = await mockImage("a red chair");
    mockNode = await withFixtureDoc(srv.sync.hocuspocus, CANVAS, (doc) => placeItem(doc, { itemId: mockItem, itemKind: "image", x: 0, y: 0 }, "local-user"));
  });

  it("excludes mock items from inspiration digest, refuses remix/ref/site sources, and prefixes title", async () => {
    expect(getStore(fixtureScope()).getItem(mockItem)?.title).toMatch(/^Placeholder: /);
    await ndjson(await send("ok", CANVAS, { selectedNodeIds: [mockNode], itemIds: [mockItem] })).rest();
    expect((parseBlock(runs().at(-1)!.stdin).inspiration?.items ?? []).map((r: { id: string }) => r.id)).not.toContain(mockItem);

    const stop = new AbortController(), stream = ndjson(await send("slow", CANVAS, { selectedNodeIds: [mockNode], itemIds: [mockItem] }, stop.signal));
    const start = (await stream.next()) as Extract<ChatEvent, { type: "start" }>;
    await stream.until((e) => e.type === "tools");
    for (const mode of ["remix", "generate"] as const) expect((await estimateRoute.POST(post("/api/generate/estimate", { mode, prompt: "p", sources: [{ itemId: mockItem }] }, { "x-stash-agent-run": start.runId }))).status).toBe(403);
    stop.abort(); await stream.rest();

    const runId = "r_" + "b".repeat(32);
    const run = { runId, scope: `canvas:${CANVAS}`, agentName: "a", conversationId: "c", allowGeneration: true, maxGenerations: 4, generations: 0, storeScope: fixtureScope(), sourceItemIds: new Set<string>(), siteSourceItemIds: new Set<string>(), push: () => {} };
    agentGlobals().runs.set(runId, run as never);
    try {
      const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "a green vase", maxCredits: 1, sources: [] }), { "x-stash-agent-run": runId }));
      expect(res.status).toBe(202);
      const { job } = (await res.json()) as { job: { itemId: string; provider: string } };
      expect([job.provider, run.sourceItemIds.has(job.itemId)]).toEqual(["mock", false]);
      await settleJobs();
      run.sourceItemIds.add(mockItem); run.siteSourceItemIds.add(mockItem);
      await expect(checkRunSources(run as never, [{ itemId: mockItem }])).rejects.toThrow(/placeholder/);
      await expect(checkSiteRunItems(new Request("http://127.0.0.1:5346/x", { headers: { host: "127.0.0.1:5346", "x-stash-agent-run": runId } }), [mockItem])).rejects.toThrow(/placeholder/);
    } finally { agentGlobals().runs.delete(runId); }
  });

  it("0-credit default mock spends nothing and stays allowed past daily cap", async () => {
    const pinned = process.env.STASH_MOCK_GEN_CREDITS; delete process.env.STASH_MOCK_GEN_CREDITS;
    try {
      await settleJobs();
      const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date())), before = spent();
      expect(before).toBeGreaterThan(0);
      for (const cap of [String(before), "0"]) {
        process.env.STASH_GEN_DAILY_CAP = cap;
        expect(((await (await estimateRoute.POST(post("/api/generate/estimate", { mode: "generate", prompt: "a blue lamp", sources: [] }))).json()) as { estimate: { allowed: boolean } }).estimate.allowed).toBe(true);
        expect((await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "a blue lamp", maxCredits: 0, sources: [] })))).status).toBe(202);
        await settleJobs(); expect(spent()).toBe(before);
      }
    } finally { process.env.STASH_MOCK_GEN_CREDITS = pinned; process.env.STASH_GEN_DAILY_CAP = "20"; }
  });

  it.skipIf(noLibrary)("board inspiration totals exclude mock placeholders", async () => {
    const { buildInspiration } = await import("@/agent-server/inspiration");
    const store = getStore(fixtureScope());
    const real = listItems({ limit: 50 }, store).items.find((i) => !i.title.startsWith("Placeholder"))!.id;
    const board = store.createBoard({ title: "NIT 1 board" }); store.addSaves(board.id, [real, mockItem]);
    const r = await buildInspiration(fixtureScope(), { scope: { type: "library" }, message: "ok", context: { surface: "library", selectedNodeIds: [], itemIds: [], boardId: board.id } } as never, { agentOrigin: "agent:chat", readCanvas: async () => [] });
    expect([r.chip.total, r.digest?.total]).toEqual([1, 1]);
    expect(r.digest?.note).not.toMatch(/shows 1 of 2/);
  });
});

describe("tool error caps & run instructions", () => {
  it("keeps 2000 chars for site make tool errors, caps others at 300, and sends full intent rules", async () => {
    await ndjson(await send("ok", "intent-empty")).rest();
    expect(parseBlock(runs().at(-1)!.stdin).lastBuilt ?? null).toBeNull();

    const failed = (await ndjson(await send("longerr", "longerr")).rest()).filter((e): e is Extract<ChatEvent, { type: "tool_result" }> => e.type === "tool_result" && !e.ok);
    const plain = failed.find((e) => e.name === "get_item"), site = failed.find((e) => e.name === "build_site");
    expect(plain?.error?.length).toBeLessThanOrEqual(300);
    expect(site?.error?.length).toBeGreaterThan(300); expect(site?.error?.length).toBeLessThanOrEqual(2000);
    expect(site?.error).toMatch(/^refused: data-sc-count/);

    await ndjson(await send("ok", "intent-rules", { allowGeneration: true })).rest();
    const sys = systemArg(runs().at(-1)!.argv);
    for (const pat of [/never start an image generation yourself/, /Run button/, /asks for advice, a prompt or options/i, /answer in chat/i, /offer to build/i, /placeholder/i, /ask in one line/i, /brand name/i, /lastBuilt/, /new frame only when/i, /retry once/i, /library/i, /gradient/i, /presetId "site-phone"/, /never make a new frame only to change its size/i, /cannot generate new video/i]) expect(sys).toMatch(pat);
    expect(sys).not.toMatch(/allow generation for the next message|Image generation is allowed|Finish with a short reply \(1-3 sentences/);
  });
});

describe("lastBuilt follow-ups & recent search_library site sources", () => {
  it("resumed and provider-switched turns revise the built frame; another selection or deletion clears lastBuilt", { timeout: 60_000 }, async () => {
    for (const [canvasId, switchProvider] of [["intent-e2e-follow", false], ["intent-e2e-switch", true]] as const) {
      const first = await ndjson(await send("site", canvasId)).rest();
      buildOf(first);
      const conversationId = (first[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
      const [built] = await siteFrames(canvasId), made = makeOf(built!.makeId!);
      expect(made.rev).toBe(1);
      if (switchProvider) agentStore(fixtureScope()).setAgentSession(conversationId, "gpt-6.3-astra", "0a1b2c3d-0000-4000-8000-000000000001");

      buildOf(await ndjson(await send("site", canvasId, { conversationId })).rest());
      const run = runs().at(-1)!;
      expect(run.argv.includes("--resume")).toBe(!switchProvider);
      expect(parseBlock(run.stdin).lastBuilt).toMatchObject({ frameId: built!.id, makeId: made.id, makeType: "site", rev: 1 });
      expect([(await siteFrames(canvasId)).map((f) => f.id), makeOf(made.id).rev]).toEqual([[built!.id], 2]);
    }

    const CANVAS = "intent-e2e-yield", first = await ndjson(await send("site", CANVAS)).rest();
    buildOf(first);
    const conversationId = (first[0] as Extract<ChatEvent, { type: "start" }>).conversationId, [built] = await siteFrames(CANVAS);
    const other = await withFixtureDoc(srv.sync.hocuspocus, CANVAS, (doc) => createFrame(doc, { makeType: "site", presetId: "site-phone", x: 3000, y: 0 }, "local-user"));
    await ndjson(await send("ok", CANVAS, { conversationId, selectedNodeIds: [other] })).rest();
    expect(parseBlock(runs().at(-1)!.stdin).lastBuilt ?? null).toBeNull();
    await ndjson(await send("ok", CANVAS, { conversationId, selectedNodeIds: [built!.id] })).rest();
    expect(parseBlock(runs().at(-1)!.stdin).lastBuilt).toMatchObject({ frameId: built!.id });
    // A page view of a website is another selection; a screen of a phone app is the app.
    const about = await withFixtureDoc(srv.sync.hocuspocus, CANVAS, (doc) => showSitePages(doc, built!.id, [{ path: "about", title: "About" }], "local-user")[0]!);
    await ndjson(await send("ok", CANVAS, { conversationId, selectedNodeIds: [about] })).rest();
    expect(parseBlock(runs().at(-1)!.stdin).lastBuilt ?? null).toBeNull();
    await withFixtureDoc(srv.sync.hocuspocus, CANVAS, (doc) => resizeFrame(doc, built!.id, { presetId: "site-iphone" }, "local-user"));
    await ndjson(await send("ok", CANVAS, { conversationId, selectedNodeIds: [about] })).rest();
    expect(parseBlock(runs().at(-1)!.stdin).lastBuilt).toMatchObject({ frameId: built!.id });
    await withFixtureDoc(srv.sync.hocuspocus, CANVAS, (doc) => remove(doc, [built!.id], "local-user"));
    await ndjson(await send("ok", CANVAS, { conversationId })).rest();
    expect(parseBlock(runs().at(-1)!.stdin).lastBuilt ?? null).toBeNull();
  });

  it("recentSourceSet keeps the last 1000 unique ids, enough for every search of a long run, and promotes repeats to the end", () => {
    const set = recentSourceSet(fixtureScope(), [...Array.from({ length: 1050 }, (_, i) => `lib-x${i}`), "lib-x10"]);
    expect([set.size, set.has("lib-x50"), set.has("lib-x51"), [...set].at(-1)]).toEqual([1000, false, true, "lib-x10"]);
    set.add("lib-x51"); expect([set.size, [...set].at(-1)]).toEqual([1000, "lib-x51"]);
    set.add("lib-new"); expect(set.has("lib-x52")).toBe(false);
  });

  it.skipIf(noLibrary)("found library images (same or prior turn) build into site; placeholders & ghosts are refused", { timeout: 60_000 }, async () => {
    const mockItem = await mockImage("a mock chair"), store = getStore(fixtureScope());
    const image = listItems({ limit: 500 } as never, store).items.find(
      (i) => i.kind === "image" && !isPlaceholderItem(fixtureScope(), i.id) && resolveSiteMedia({ itemId: i.id, part: null }, (id) => findItem(id, store), store, "image"),
    )!.id;
    const spec = (itemId: string) => ({ source: "spec", expectRev: 0, spec: { title: "Sources", lang: "en", palette: [], fontItemIds: [], mode: "static", pages: [{ path: "index", title: "Home", sections: [{ name: "Pic", html: `<img src="stash:${itemId}" alt="x">` }] }] } });
    const call = (makeId: string, runId: string, itemId: string) =>
      siteBuild.POST(post(`/api/makes/${makeId}/site/build`, spec(itemId), { "x-stash-agent-run": runId }), { params: Promise.resolve({ makeId }) });

    const make1 = new MakeStore(getStore(fixtureScope("intent-e2e-sources"))).ensure({ canvasId: "intent-e2e-sources", frameId: "f_src", makeType: "site", title: "Sources" });
    const stop1 = new AbortController(), s1 = ndjson(await send("search", "intent-e2e-sources", { message: `find coffee images ids:${image},lib-item-ghost,${mockItem}` }, stop1.signal));
    const start1 = (await s1.next()) as Extract<ChatEvent, { type: "start" }>;
    await s1.until((e) => e.type === "tool_result");
    const ok = await call(make1.id, start1.runId, image);
    expect(ok.status, await ok.clone().text()).toBe(200);
    const built = (await ok.json()) as { version: { rev: number; warnings: string[] } };
    expect([built.version.rev, built.version.warnings.filter((w) => /not available/.test(w))]).toEqual([1, []]);
    expect(makeOf(make1.id).madeFrom).toEqual(expect.arrayContaining([expect.objectContaining({ itemId: image })]));
    expect([(await call(make1.id, start1.runId, mockItem)).status, (await call(make1.id, start1.runId, "lib-item-ghost")).status]).toEqual([403, 403]);
    stop1.abort(); await s1.rest();

    const make2 = new MakeStore(getStore(fixtureScope("intent-e2e-sources-2"))).ensure({ canvasId: "intent-e2e-sources-2", frameId: "f_src2", makeType: "site", title: "Sources" });
    const c1 = new AbortController(), t1 = ndjson(await send("search", "intent-e2e-sources-2", { message: `find coffee images ids:${image}` }, c1.signal));
    const st1 = (await t1.next()) as Extract<ChatEvent, { type: "start" }>;
    await t1.until((e) => e.type === "tool_result"); c1.abort(); await t1.rest();
    const c2 = new AbortController(), t2 = ndjson(await send("search", "intent-e2e-sources-2", { conversationId: st1.conversationId, message: "now build it ids:none" }, c2.signal));
    const st2 = (await t2.next()) as Extract<ChatEvent, { type: "start" }>;
    await t2.until((e) => e.type === "tool_result");
    expect((await call(make2.id, st2.runId, image)).status).toBe(200);
    c2.abort(); await t2.rest();
  });
});
